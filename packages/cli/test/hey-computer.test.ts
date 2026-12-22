import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { addressed, type HelperApi, hearName, LiveController, startHelper } from "@fry/live";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { buildForm, sayToFile } from "../../live/test/fixtures/windows/form.js";
import { Assistant, type AssistantState } from "../src/assistant/assistant.js";
import type { SystemControl } from "../src/assistant/system.js";
import { findWhisper, type WhisperServer, whisperServer } from "../src/assistant/whisper.js";

// Phase 10 §11: Hey Fry from end to end on macOS and Windows, as hey-desktop.test.ts does on
// Linux: speech from the system's own voice, the real speech model, orb and app; only the model
// that thinks is scripted. Then the shortcut a person clicks. It uses the screen, the mouse and
// the user's own settings folder, so it runs only when asked for: FRY_HEY_COMPUTER_TESTS=1.
const mac = process.platform === "darwin";
const skip = (!mac && process.platform !== "win32") || process.env.FRY_HEY_COMPUTER_TESTS !== "1";
const DATA = join(homedir(), ".local/share/fry");
const OUT = process.env.FRY_TEST_OUT;
const RATE = 16_000;
const MAIN = join(import.meta.dirname, "../dist/main.js");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The system's voice saying each phrase, each starting at its time. */
function speech(dir: string, phrases: { at: number; text: string }[], total: number): { wav: string; ends: number[] } {
  const pcm = Buffer.alloc(total * RATE * 2);
  const ends = phrases.map(({ at, text }, i) => {
    const one = join(dir, `phrase-${i}.wav`);
    if (mac) execFileSync("say", ["-o", one, `--data-format=LEI16@${RATE}`, text]);
    else sayToFile(one, text);
    const file = readFileSync(one);
    const data = file.indexOf("data") + 8;
    const samples = file.subarray(data, data + file.readUInt32LE(data - 4));
    samples.copy(pcm, at * RATE * 2);
    return at + samples.length / RATE / 2;
  });
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + pcm.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(pcm.length, 40);
  const wav = join(dir, "speech.wav");
  writeFileSync(wav, Buffer.concat([head, pcm]));
  return { wav, ends };
}

const PHRASES = [
  { at: 1, text: "We should ask them about the garden tomorrow." },
  { at: 6, text: "Hey Fry, what time is it?" },
  { at: 13, text: "Hey Fry, put Porto in the name and send the form." },
  { at: 22, text: "Yes." },
];

describe.skipIf(skip)("Hey Fry on this computer", () => {
  const { program, model } = findWhisper(undefined, DATA);
  const dir = mkdtempSync(join(tmpdir(), "fry-hey-"));
  let ears: WhisperServer;
  let form: ChildProcess;
  let printed = "";

  beforeAll(async () => {
    if (!program || !model) throw new Error(`no whisper here: ${JSON.stringify({ program, model })}`);
    if (OUT) mkdirSync(OUT, { recursive: true });
    const server = whisperServer({ program, model });
    // What was heard, for the log: this speech is made up.
    ears = {
      ...server,
      transcribe: async (wav2, signal, hint) => {
        const t = performance.now();
        const heard = await server.transcribe(wav2, signal, hint).catch((e: unknown) => `(${String(e)})`);
        console.log(`heard in ${Math.round(performance.now() - t)} ms, ${((wav2.length - 44) / 32_000).toFixed(1)} s of sound${hint ? ", told the name" : ""}: ${heard}`);
        return heard;
      },
    };
    let file = "";
    if (mac) {
      file = join(dir, "form");
      execFileSync("swiftc", ["-o", file, join(import.meta.dirname, "../../live/test/fixtures/macos/form.swift")], { stdio: "inherit" });
    } else file = buildForm();
    form = spawn(file, [], { stdio: ["ignore", "pipe", "inherit"] });
    form.stdout!.on("data", (b: Buffer) => (printed += b.toString()));
    const t = performance.now();
    await ears.start();
    console.log(`speech server ready in ${Math.round(performance.now() - t)} ms`);
  }, 240_000);

  afterAll(() => {
    ears?.stop();
    form?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(!mac)("knows its name from many voices", async () => {
    const list = execFileSync("say", ["-v", "?"], { encoding: "utf8" });
    const voices = [...list.matchAll(/^(.+?)\s{2,}(en_\w+)\s/gm)].map((m) => ({ voice: m[1]!, lang: m[2]! })).filter((v) => /^(Samantha|Daniel|Karen|Moira|Rishi|Tessa|Veena|Fred|Alex)\b/.test(v.voice)).slice(0, 8);
    let woke = 0;
    for (const { voice, lang } of voices) {
      const file = join(dir, "name.wav");
      execFileSync("say", ["-v", voice, "-o", file, `--data-format=LEI16@${RATE}`, "Hey Fry, what time is it?"]);
      const wav = readFileSync(file);
      const plain = await ears.transcribe(wav);
      const named = addressed(plain, ["fry"]) ? plain : await hearName(ears, wav, plain, ["fry"]);
      if (named) woke++;
      console.log(`${voice} (${lang}): ${named ? "woke" : "did not wake"}`);
    }
    expect(voices.length).toBeGreaterThan(0);
    expect(woke / voices.length).toBeGreaterThanOrEqual(0.7);
  }, 60_000);

  it("sleeps through talk, wakes on its name, shows the orb, and asks before it sends", async () => {
    const { wav, ends } = speech(dir, PHRASES, 25);
    const helper: HelperApi = await startHelper();
    await helper.startInput();
    let app = "";
    for (let i = 0; i < 100 && !app; i++) {
      app = (await helper.apps()).find((a) => a.windows.some((w) => w.title === "Fry form"))?.name ?? "";
      if (!app) await wait(100);
    }
    const text = (await new LiveController(helper, { apps: [app] }).look(app)).text;
    const ref = (role: string, name: string) => new RegExp(`(e\\d+) ${role} "${name}"`).exec(text)![1]!;
    const provider = new ScriptedProvider();
    provider.queue(
      { calls: [{ name: "live_look", args: { app } }] },
      { calls: [{ name: "live_act", args: { app, actions: [{ do: "set", ref: ref("text", "Name"), text: "Porto" }, { do: "click", ref: ref("button", "Send") }] } }] },
      { text: "It's sent." },
    );
    const log = new EventLog(":memory:");
    const states: { state: AssistantState; text?: string; at: number }[] = [];
    const said: { text: string; at: number }[] = [];
    const assistant = new Assistant({
      config: { followUpSeconds: 1 },
      live: { previewMs: 100, voice: { source: `file:${wav}` } },
      dataDir: dir,
      timersFile: join(dir, "timers.json"),
      cwd: dir,
      helper,
      transcriber: ears,
      speaker: { say: async (t) => void said.push({ text: t, at: Date.now() }), cancel: () => {} },
      system: {} as SystemControl,
      standby: true,
      openSession: async () => {
        const session = Session.create({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, mode: "ask" });
        return { session, dispose: async () => session.close() };
      },
      notify: () => {},
      log: (l) => console.log(l),
      onState: (state, text) => void states.push({ state, ...(text ? { text } : {}), at: Date.now() }),
    });
    const orbs = new Set<string>();
    const t0 = Date.now();
    await assistant.start();
    try {
      for (const end = Date.now() + 40_000; Date.now() < end && !states.some((s) => s.text === "It's sent."); ) {
        const { orb } = JSON.parse((await helper.shell("Marks")).result as string) as { orb: { state: string; frames: number } | null };
        if (orb && !orbs.has(orb.state)) {
          orbs.add(orb.state);
          if (OUT) writeFileSync(join(OUT, `hey-${orb.state}.png`), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
        }
        await wait(200);
      }
      expect(said.map((s) => s.text)).toEqual([expect.stringMatching(/^It's \d+:\d\d [AP]M\.$/), expect.stringMatching(/"Send".*it sends or publishes something\. Shall I\?$/)]);
      // An order that was carried out is shown, not said.
      expect(states.map((s) => s.text)).toContain("It's sent.");
      expect(printed).toMatch(/Sent: Porto agree=false/);
      expect(states[0]!.state).toBe("listening");
      expect(states[0]!.at).toBeGreaterThan(t0 + PHRASES[1]!.at * 1000);
      expect([...orbs]).toEqual(expect.arrayContaining(["listening", "asking"]));
      const second = states.find((s) => s.state === "listening" && s.at > t0 + PHRASES[2]!.at * 1000)!;
      console.log(`Hey Fry: orb ${states[0]!.at - t0 - PHRASES[1]!.at * 1000} ms and ${second.at - t0 - PHRASES[2]!.at * 1000} ms after "Hey" began; time answered ${Math.round(said[0]!.at - t0 - ends[1]! * 1000)} ms after the question ended; question asked ${Math.round(said[1]!.at - t0 - ends[2]! * 1000)} ms after the request ended.`);
    } finally {
      await assistant.close();
      log.close();
    }
  }, 90_000);

  it("starts from the shortcut a person clicks, answers what is typed, and stops", async () => {
    const config = join(homedir(), ".config/fry/config.json");
    if (existsSync(config)) throw new Error("this test writes Fry's settings, and there are some already");
    // The test machines have no microphone.
    const quiet = speech(mkdtempSync(join(tmpdir(), "fry-quiet-")), [], 120).wav;
    mkdirSync(join(homedir(), ".config/fry"), { recursive: true });
    writeFileSync(config, JSON.stringify({ model: "demo", live: { voice: { source: `file:${quiet}` } } }));
    const fry = (...args: string[]) => {
      const r = spawnSync(process.execPath, [MAIN, ...args], { encoding: "utf8", timeout: 70_000 });
      console.log(`$ fry ${args.join(" ")}\n${r.stdout}${r.stderr}`);
      return r;
    };
    try {
      expect(fry("shortcuts", "install", "--login").status).toBe(0);
      if (mac) execFileSync("open", [join(homedir(), "Applications/Hey Fry.app")]);
      else spawnSync("explorer.exe", [join(process.env.APPDATA!, "Microsoft\\Windows\\Start Menu\\Programs\\Hey Fry.lnk")]);
      const running = () => spawnSync(process.execPath, [MAIN, "hey", "status"], { encoding: "utf8" });
      let status = running();
      for (let i = 0; i < 40 && !status.stdout.includes(": listening"); i++) {
        await wait(500);
        status = running();
      }
      if (status.status !== 0 && mac) console.log(readFileSync(join(homedir(), "Library/Logs/hey-fry.log"), "utf8"));
      // The click meant "listen", so it does.
      expect(status.stdout).toMatch(/^Running .*: listening\./);
      if (OUT) {
        if (mac) spawnSync("screencapture", ["-x", join(OUT, "clicked.png")], { timeout: 10_000 });
      }
      // Clicked again while it runs: the same one listens, and there is no second.
      const pid = /pid (\d+)/.exec(status.stdout)![1];
      if (mac) execFileSync("open", [join(homedir(), "Applications/Hey Fry.app")]);
      else spawnSync("explorer.exe", [join(process.env.APPDATA!, "Microsoft\\Windows\\Start Menu\\Programs\\Hey Fry.lnk")]);
      await wait(2500);
      expect(running().stdout).toContain(`pid ${pid}`);
      expect(fry("hey", "what", "time", "is", "it").status).toBe(0);
      expect(fry("hey", "stop").status).toBe(0);
      await wait(1500);
      expect(running().status).toBe(1);
      expect(fry("shortcuts", "remove").status).toBe(0);
    } finally {
      spawnSync(process.execPath, [MAIN, "hey", "stop"]);
      rmSync(config, { force: true });
    }
  }, 120_000);
});
