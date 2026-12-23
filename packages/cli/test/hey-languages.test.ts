import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dismissal, interpretSpeech, LANGUAGES, line, macVoices, normalizeSpeech, routineName, speakLanguage } from "@fry/live";
import { afterEach, describe, expect, it } from "vitest";
import { heyCommand } from "../src/assistant/command.js";
import { findNeural, neuralSpeaker, neuralSteps } from "../src/assistant/neural.js";
import { aloud, saysYes } from "../src/assistant/policy.js";
import { findWhisper } from "../src/assistant/whisper.js";
import { asksSomething, isCommand } from "../src/assistant/words.js";
import { folder, setup, wait } from "./hey-harness.js";

// Hey Fry in other languages, its natural voice, and being shown how (Phase 15 §7, §11).

afterEach(() => speakLanguage(undefined));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("another language", () => {
  it("knows yes, no, its end and its name in each", () => {
    for (const [code, l] of Object.entries(LANGUAGES)) {
      speakLanguage(code);
      const first = (list: string) => list.split("|")[0]!;
      expect(saysYes(first(l.yes)), code).toBe(true);
      expect(saysYes(first(l.no)), code).toBe(false);
      expect(dismissal(l.go.split("|").find((w) => !l.greet.split("|").includes(w))!, ["fry"], true), code).toBe("dismiss");
      expect(dismissal(first(l.hush), ["fry"], false), code).toBe("stop");
      expect(interpretSpeech(first(l.yes), { mode: "wake", approvalPending: true }), code).toEqual({ kind: "approve", decision: "allow" });
      expect(interpretSpeech(first(l.no), { mode: "wake", approvalPending: true }), code).toEqual({ kind: "approve", decision: "deny" });
      expect(interpretSpeech(`${first(l.greet)} fry, x y`, { mode: "wake" }), code).toEqual({ kind: "message", text: "x y" });
      // Every sentence is there, and keeps what is filled in.
      expect(Object.keys(l.say)).toHaveLength(24);
      expect(line("watched", { n: 7 }), code).toContain("7");
      expect(line("changes", { text: "Ada" }), code).toContain("Ada");
    }
    speakLanguage("hi");
    expect(normalizeSpeech("हे फ्राई, क्या समय है?")).toBe("हे फ्राई क्या समय है");
    expect(interpretSpeech("हे फ्राई, मेल खोलो", { mode: "wake" })).toEqual({ kind: "message", text: "मेल खोलो" });
  });

  it("does not take a yes inside a sentence for a yes", () => {
    speakLanguage("es");
    for (const t of ["sí pero no lo mandes", "claro que no", "no sí"]) expect(saysYes(t), t).toBe(false);
    expect(saysYes("Sí, claro.")).toBe(true);
  });

  it("tells orders from questions, and asks in the language with the names as they are", () => {
    speakLanguage("de");
    expect([isCommand("Öffne bitte mein Postfach"), asksSomething("Wie ist das Wetter")]).toEqual([true, true]);
    expect(aloud('Mail: button "Senden" — it sends or publishes something')).toBe("Senden. Damit wird etwas gesendet oder veröffentlicht. Soll ich?");
    expect(aloud("Files: it deletes something")).toBe("Damit wird etwas gelöscht. Soll ich?");
  });

  it("changes nothing in English", () => {
    expect([saysYes("sí"), saysYes("yes"), line("offer")]).toEqual([false, true, "Shall I remember how to do that?"]);
    expect(dismissal("gracias", ["fry"], true)).toBeUndefined();
  });

  it("speaks it: the model is told, and a yes by voice counts", async () => {
    speakLanguage("fr");
    const t = setup({ config: { language: "fr" } });
    await t.assistant.start();
    t.provider.queue({ calls: [{ name: "bash", args: { command: "rm -r old" } }] }, { text: "C'est supprimé, il en reste deux." });
    await t.speech("Hey Fry, supprime le dossier old");
    await wait(() => t.said.length === 1, "the question");
    expect(t.said[0]).toBe("Cela lance une commande. Je le fais ?");
    await wait(() => t.assistant.state === "asking", "asking");
    await t.speech("Non merci");
    await wait(() => t.provider.requests.length === 2, "the answer");
    expect(JSON.stringify(t.provider.requests[1]!.messages.at(-1))).toMatch(/denied|declined|refused|not allowed/i);
    expect(t.abouts[0]).toContain("The user speaks French with you");
  });

  it("uses a model that knows the language, and the voices that speak it", () => {
    const dir = folder();
    mkdirSync(join(dir, "whisper"));
    for (const f of ["ggml-base.bin", "ggml-base.en.bin"]) writeFileSync(join(dir, "whisper", f), "lmgg");
    expect(findWhisper(undefined, dir, { PATH: "" }).model).toBe(join(dir, "whisper", "ggml-base.en.bin"));
    speakLanguage("it");
    expect(findWhisper(undefined, dir, { PATH: "" }).model).toBe(join(dir, "whisper", "ggml-base.bin"));
    expect(findWhisper({ command: ["whisper-cli", "-m", join(dir, "whisper", "ggml-base.en.bin")] }, dir, { PATH: "" }).model).toBe(join(dir, "whisper", "ggml-base.bin"));
    expect(macVoices("Alice   it_IT    # Ciao!\nSamantha   en_US    # Hello!\n", "it").map((v) => v.name)).toEqual(["Alice"]);
  });

  it("takes no web page for a model, which a download that failed leaves", async () => {
    const dir = folder();
    mkdirSync(join(dir, "whisper"));
    writeFileSync(join(dir, "whisper", "ggml-base.en.bin"), "<html><body><h1>504 Gateway Time-out</h1></body></html>");
    expect(findWhisper(undefined, dir, { PATH: "" }).model).toBeUndefined();
    const out: string[] = [];
    expect(await heyCommand(["setup"], { dataDir: dir, config: {}, print: (l: string) => void out.push(l), notify: () => {} } as never)).toBe(1);
    expect(out.join("\n")).toMatch(/Speech model: {2}missing[\s\S]*curl(\.exe)? -L --fail /);
  });

  it("is chosen with one command, and names what is missing", async () => {
    const out: string[] = [];
    let saved: unknown;
    const ctx = { dataDir: folder(), config: { names: ["jarvis"], voice: "Samantha" }, print: (l: string) => void out.push(l), notify: () => {}, transcriber: () => { throw new Error("none"); }, openSession: async () => { throw new Error("none"); }, save: (c: unknown) => (saved = c) };
    await heyCommand(["language", "español"], ctx as never);
    expect(saved).toMatchObject({ names: ["jarvis"], language: "es" });
    expect(saved).not.toMatchObject({ voice: "Samantha" });
    expect(out.join("\n")).toContain("ggml-base.bin");
    expect(await heyCommand(["language", "klingon"], ctx as never)).toBe(1);
  });

  it("names a routine in another script always the same, and not like another", () => {
    expect(routineName("Envía el informe")).toBe("envia-el-informe");
    expect(routineName("मेल भेजो")).toBe(routineName("मेल भेजो!"));
    expect(routineName("मेल भेजो")).not.toBe(routineName("मेल खोलो"));
  });
});

describe.skipIf(process.platform === "win32")("the natural voice", () => {
  /** A stand-in for Piper's server: a program with the same address and answer. */
  const install = (dir: string, code: string, voice = "en_US-lessac-medium") => {
    const bin = join(dir, "voice", "env", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "python"), `#!${process.execPath}\n${code}`);
    chmodSync(join(bin, "python"), 0o755);
    writeFileSync(join(dir, "voice", `${voice}.onnx`), "x");
  };
  const SERVER = `
const http = require("http"); const a = process.argv; const port = Number(a[a.indexOf("--port") + 1]);
const wav = Buffer.alloc(44 + 100); wav.write("RIFF", 0); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(22050, 24); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(100, 40);
http.createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => { if (q.url === "/synthesize") { if (JSON.parse(b).text.includes("break")) { r.writeHead(500); return r.end(); } r.end(wav); } else r.end("{}"); }); }).listen(port, "127.0.0.1");`;
  const own = () => {
    const said: string[] = [];
    return { said, say: async (t: string) => void said.push(t), cancel: () => {}, render: async () => ({ pcm: Buffer.alloc(2), rate: 1 }) };
  };

  it("speaks once it is installed, and the computer's own voice does when it cannot", async () => {
    const dir = folder();
    expect(findNeural(dir)).toBeUndefined();
    expect(neuralSteps(dir).join("\n")).toContain("piper_tts.download_voices en_US-lessac-medium");
    install(dir, SERVER);
    const found = findNeural(dir)!;
    expect(found.voice).toBe("en_US-lessac-medium");
    const log: string[] = [];
    const speaker = neuralSpeaker(found, own(), { log: (l) => log.push(l) });
    try {
      expect(await speaker.render!("Hello.")).toMatchObject({ rate: 22_050 });
      expect((await speaker.render!("Now break."))!.rate).toBe(1);
      expect(log[0]).toContain("own voice speaks instead");
    } finally {
      speaker.stop();
    }
    speakLanguage("de");
    expect(findNeural(dir)).toBeUndefined();
    expect(neuralSteps(dir)).toEqual([expect.stringContaining("de_DE-thorsten-medium")]);
  });

  it("does not wait for one that does not start", async () => {
    const dir = folder();
    install(dir, "process.exit(3)");
    const speaker = neuralSpeaker(findNeural(dir)!, own());
    expect((await speaker.render!("Hello."))!.rate).toBe(1);
  });
});

describe("being shown how, by voice", () => {
  it("is silent until it hears done, says what it saw, and keeps it after a yes", async () => {
    const t = setup();
    Object.assign(t.helper, { record: async () => ({ ok: true, keys: true }) });
    await t.assistant.start();
    await t.speech("Hey Fry, watch me write to mia");
    await wait(() => t.said.length === 1, "show me");
    expect(t.said[0]).toContain("Show me");
    await wait(() => t.assistant.state === "asleep", "asleep");
    const to = t.helper.apps_[0]!.controls[0]!;
    to.states = ["sensitive", "focused"];
    const click = (role: string, name: string, n: number) => t.helper.emit({ event: "user-click", app: "geary", window: "", button: "left", x: 1, y: 1, chain: [{ role, name, path: [0, 0, n] }] });
    click("text", "To", 0);
    await pause(80);
    to.text = "mia";
    click("check box", "Request receipt", 2);
    await pause(80);
    // Not for it, and not done: nothing happens, and no model hears of it.
    await t.speech("Hey Fry, what time is it");
    await pause(100);
    expect(t.said).toHaveLength(1);
    await t.speech("Hey Fry, done");
    await wait(() => t.said.length === 3, "the question");
    expect(t.said.slice(1)).toEqual(["I saw 2 steps.", "Is mia different each time?"]);
    await wait(() => t.assistant.state === "asking", "asking");
    await t.speech("Yes");
    await wait(() => t.said.at(-1) === "Shall I keep it?" && t.assistant.state === "asking", "keep");
    await t.speech("Yes");
    await wait(() => t.said.at(-1) === "Kept: write to to.", "kept");
    expect(t.routines.said("write to Ada")!.values).toEqual({ to: "Ada" });
    expect(t.provider.requests).toHaveLength(0);
  });

  it("forgets it when told to", async () => {
    const t = setup();
    Object.assign(t.helper, { record: async () => ({ ok: true, keys: true }) });
    await t.assistant.start();
    await t.speech("Hey Fry, watch me");
    await wait(() => t.said.length === 1 && t.assistant.state === "asleep", "show me");
    await t.speech("Hey Fry, never mind");
    await wait(() => t.said.length === 2, "forgotten");
    expect(t.said[1]).toBe("Not kept.");
    expect(t.routines.list()).toEqual([]);
  });
});
