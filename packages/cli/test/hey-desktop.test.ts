import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { type HelperApi, LiveController, overlayExtensionPath, type PrivateSession, privateSessionMissing, startHelper, startPrivateSession } from "@fry/live";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { Assistant, type AssistantState } from "../src/assistant/assistant.js";
import type { SystemControl } from "../src/assistant/system.js";
import { findWhisper, type WhisperServer, whisperServer } from "../src/assistant/whisper.js";

// Phase 10 §11: Hey Fry from end to end in a private GNOME session. Recorded speech played in
// real time, the real speech model on this computer, the real orb and a real app; only the
// model that thinks is scripted. Skipped where the speech model or GNOME is missing.

const FIXTURES = join(import.meta.dirname, "../../live/test/fixtures");
const { program, model } = findWhisper(undefined, join(homedir(), ".local/share/fry"));
const skip = process.platform !== "linux" || privateSessionMissing().length > 0 || !program || !model || process.env.FRY_SKIP_DESKTOP_TESTS === "1";

const PHRASES = [
  { at: 0.5, text: "We should ask them about the garden tomorrow." },
  { at: 5, text: "Hey Fry, what time is it?" },
  { at: 11, text: "Hey Fry, put Porto in the name and send the form." },
  { at: 18.5, text: "Yes." },
];

describe.skipIf(skip)("Hey Fry in a private GNOME session", () => {
  let desk: PrivateSession;
  let helper: HelperApi;
  let ears: WhisperServer;
  let sent = "";
  const dir = mkdtempSync(join(tmpdir(), "fry-hey-desk-"));

  beforeAll(async () => {
    ears = whisperServer({ program: program!, model: model! });
    [desk] = await Promise.all([startPrivateSession({ extensions: [overlayExtensionPath()] }), ears.start()]);
    helper = await startHelper({ env: desk.env });
    await helper.startInput();
    desk.launch("python3", [join(FIXTURES, "gtk3_form.py")], { output: true }).stdout!.on("data", (b: Buffer) => (sent += b.toString()));
  }, 60_000);

  afterAll(async () => {
    ears?.stop();
    await helper?.stop();
    await desk?.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sleeps through talk, wakes on its name before the sentence is over, and asks before it sends", async () => {
    const wav = join(dir, "speech.wav");
    const made = JSON.parse(execFileSync("python3", ["-I", join(FIXTURES, "speech.py"), wav, ...PHRASES.flatMap((p) => [`at:${p.at}`, p.text]), "silence:2"], { encoding: "utf8" })) as { phrases: { start: number; end: number }[] };
    let app = "";
    for (let i = 0; i < 100 && !app; i++) {
      app = (await helper.apps()).find((a) => a.windows.some((w) => w.title === "Fry GTK3 form"))?.name ?? "";
      if (!app) await new Promise((r) => setTimeout(r, 100));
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
    const t0 = Date.now();
    await assistant.start();
    const since = (i: number, edge: "start" | "end") => t0 + made.phrases[i]![edge] * 1000;
    try {
      for (let i = 0; i < 280 && !states.some((s) => s.text === "It's sent."); i++) await new Promise((r) => setTimeout(r, 100));
      expect(said.map((s) => s.text)).toEqual([expect.stringMatching(/^It's \d+:\d\d [AP]M\.$/), expect.stringMatching(/"Send".*it sends or publishes something\. Shall I\?$/)]);
      // An order that was carried out is shown, not said.
      expect(states.map((s) => s.text)).toContain("It's sent.");
      expect(sent.trim()).toBe("Sent: Porto agree=False");
      // Nothing at all while others talked.
      const first = states[0]!;
      expect(first.state).toBe("listening");
      expect(first.at).toBeGreaterThan(since(1, "start"));
      // The orb is there before the user has finished the sentence with the name in it.
      const second = states.find((s) => s.state === "listening" && s.at > since(2, "start"))!;
      expect(second.at).toBeLessThan(since(2, "end"));
      console.log(`Hey Fry: orb ${first.at - since(1, "start")} ms and ${second.at - since(2, "start")} ms after "Hey" began; time answered ${said[0]!.at - since(1, "end")} ms after the question ended; question asked ${said[1]!.at - since(2, "end")} ms after the request ended.`);
    } finally {
      await assistant.close();
      log.close();
    }
  }, 60_000);
});
