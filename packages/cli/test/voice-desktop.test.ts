import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { type HelperApi, LiveController, overlayExtensionPath, type PrivateSession, privateSessionMissing, startHelper, startPrivateSession } from "@fry/live";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { liveControl } from "../src/live-command.js";
import { voiceTranscriber } from "../src/voice-stt.js";

// Phase 8 §14.3, the stage D done check: a task done by voice alone, with a spoken correction
// while Fry works and a spoken "yes" to the Send gate. The audio is speech made with espeak-ng,
// played in real time into the helper's voice detection; speech to text is a stand-in server
// that answers with the phrases in order; the model is scripted. All in a private GNOME session.

const FIXTURES = join(import.meta.dirname, "../../live/test/fixtures");
const missing = process.platform === "linux" ? privateSessionMissing() : ["Linux"];
const espeak = (() => {
  try {
    execFileSync("python3", ["-I", "-c", "import ctypes; ctypes.CDLL('libespeak-ng.so.1')"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = missing.length > 0 || !espeak || process.env.FRY_SKIP_DESKTOP_TESTS === "1";

const PHRASES = [
  { at: 0.3, text: "Fry, put Lisbon in the name and send the form." },
  { at: 4.8, text: "Fry, sorry, the name is Porto." },
  { at: 10.5, text: "Yes." },
];

describe.skipIf(skip)("voice in a private GNOME session (the stage D check)", () => {
  let desk: PrivateSession;
  let helper: HelperApi;
  let server: Server;
  let port = 0;
  const dirs: string[] = [];
  const heardAt: number[] = [];
  let sent = "";

  beforeAll(async () => {
    desk = await startPrivateSession({ extensions: [overlayExtensionPath()] });
    helper = await startHelper({ env: desk.env });
    await helper.startInput();
    const app = desk.launch("python3", [join(FIXTURES, "gtk3_form.py")], { output: true });
    app.stdout!.on("data", (b: Buffer) => (sent += b.toString()));
    const texts = PHRASES.map((p) => p.text);
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        heardAt.push(Date.now());
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ text: texts.shift() ?? "" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterAll(async () => {
    server?.close();
    await helper?.stop();
    await desk?.stop();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  it("does a task by voice alone: an instruction, a correction mid-batch, and yes to the gate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-voice-check-"));
    dirs.push(dir);
    const wav = join(dir, "speech.wav");
    const made = JSON.parse(execFileSync("python3", ["-I", join(FIXTURES, "speech.py"), wav, ...PHRASES.flatMap((p) => [`at:${p.at}`, p.text])], { encoding: "utf8" })) as { phrases: { start: number; end: number }[] };

    // The model reads references from a look, as the scripted calls below assume.
    let app = "";
    for (let i = 0; i < 100 && !app; i++) {
      app = (await helper.apps()).find((a) => a.windows.some((w) => w.title === "Fry GTK3 form"))?.name ?? "";
      if (!app) await new Promise((r) => setTimeout(r, 100));
    }
    const text = (await new LiveController(helper, { apps: [app] }).look(app)).text;
    const ref = (role: string, name: string) => new RegExp(`(e\\d+) ${role} "${name}"`).exec(text)![1]!;
    const [nameRef, agree, send] = [ref("text", "Name"), ref("check box", "I agree"), ref("button", "Send")];

    const provider = new ScriptedProvider();
    provider.queue(
      // Turn 1, "put Lisbon in the name and send": a batch that is still running when the correction comes.
      { calls: [{ name: "live_look", args: { app } }] },
      { calls: [{ name: "live_act", args: { app, actions: [{ do: "set", ref: nameRef, text: "Lisbon" }, { do: "wait", ms: 4000 }, { do: "toggle", ref: agree }] } }] },
      // Turn 2, the correction: Porto, then Send, which asks first.
      { calls: [{ name: "live_act", args: { app, actions: [{ do: "set", ref: nameRef, text: "Porto" }, { do: "click", ref: send }] } }] },
      { text: "Sent with the name Porto." },
    );
    const log = new EventLog(":memory:");
    const session = Session.create({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, tools: [], mode: "full" });
    const stt = { baseUrl: `http://127.0.0.1:${port}/v1` };
    const control = liveControl({
      dataDir: dir,
      helper,
      config: { previewMs: 100, voice: { mode: "wake", source: `file:${wav}`, stt } },
      transcriber: () => voiceTranscriber(stt, () => undefined),
    });
    expect((await control.command(app, session)).level).toBe("success");

    const speechStarts: number[] = [];
    const actionsAt: number[] = [];
    helper.onEvent((e) => {
      if (e.event === "speech-start") speechStarts.push(Date.now());
    });
    session.subscribe((e) => {
      if (e.type === "tool.result" || e.type === "permission.requested") actionsAt.push(Date.now());
    });
    const t0 = Date.now();
    await control.voice("on", session);
    // The task ends when the form says it was sent.
    for (let i = 0; i < 300 && !sent.includes("Sent:"); i++) await new Promise((r) => setTimeout(r, 100));
    while (session.busy) await new Promise((r) => setTimeout(r, 50));

    expect(sent.trim()).toBe("Sent: Porto agree=False");
    const said = session.events().filter((e) => e.type === "user.message").map((e) => (e as { text: string }).text);
    expect(said).toEqual(["put Lisbon in the name and send the form.", "sorry, the name is Porto."]);
    const results = session.events().filter((e) => e.type === "tool.result" && e.name === "live_act").map((e) => (e as { content: string }).content);
    // The step after the correction began was never done.
    expect(results[0]).toContain("not run: interrupted");
    expect(results[0]).not.toContain("toggle");
    expect(session.events().filter((e) => e.type === "permission.decided" && e.by === "user").map((e) => (e as { decision: string }).decision)).toEqual(["allow"]);

    // Barge-in: speech detected against where the phrase starts in the audio, and how long
    // until the turn stopped (the phrase, 600 ms of silence and speech to text).
    const delays = made.phrases.map((p, i) => speechStarts[i]! - (t0 + p.start * 1000));
    const ended = session.events().find((e) => e.type === "turn.ended" && (e as { reason: string }).reason === "interrupted");
    expect(ended).toBeDefined();
    console.log(`Fry Live voice: speech heard ${delays.map((d) => `${d} ms`).join(", ")} after it began; text back ${heardAt.map((t, i) => `${t - (t0 + made.phrases[i]!.end * 1000)} ms`).join(", ")} after each phrase ended.`);
    // Run alone this is within about 50 ms (§18). Alongside the whole suite the machine is busy
    // and the audio can start late, so the bound only catches speech that was not heard at all.
    const bound = process.env.FRY_VOICE_TIMING_MS ? Number(process.env.FRY_VOICE_TIMING_MS) : 3000;
    for (const d of delays) expect(Math.abs(d)).toBeLessThan(bound);
    await control.close();
    session.close();
    log.close();
  }, 60_000);
});
