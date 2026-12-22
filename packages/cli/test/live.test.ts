import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentBackendHost, type AgentSpec, agentModel, EventLog, Session, type SessionEvent } from "@fry/core";
import { forgetLive, formatLiveStats, liveStats, restoreTokenPath } from "@fry/live";
import { afterEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { liveControl } from "../src/live-command.js";
import { voiceTranscriber } from "../src/voice-stt.js";

// Phase 8 §12: /live and `fry live` on a terminal's session, with an in-memory helper.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const setup = () => {
  const dataDir = mkdtempSync(join(tmpdir(), "fry-live-cli-"));
  dirs.push(dataDir);
  const helper = new FakeHelper([mailApp()]);
  const notices: string[] = [];
  const control = liveControl({ dataDir, helper, notice: (t) => notices.push(t) });
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const make = () => Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [], mode: "auto" });
  return { dataDir, helper, notices, control, provider, log, make };
};

describe("live control on a terminal", () => {
  it("starts on /live <apps>, adds the tools and the prompt section, and takes them away on stop", async () => {
    const { control, make, provider, log } = setup();
    const session = make();
    expect((await control.command("pause", session)).text).toMatch(/off/);
    expect((await control.command("", session)).text).toMatch(/Name the apps/);
    const started = await control.command("geary", session);
    expect(started.level).toBe("success");
    expect(started.text).toContain("Fry Live is on for geary");
    expect(session.toolNames).toEqual(["live_act", "live_apps", "live_look"]);
    expect(control.status()).toBe("live · geary · 0 actions");
    provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { text: "I see a draft." });
    await session.prompt("look at my mail");
    expect(provider.requests[0]?.system).toContain("# Live control");
    expect(control.status()).toBe("live · geary · 0 actions");
    expect((await control.command("apps geary,files", session)).text).toBe("Fry may now use geary, files.");
    expect((await control.command("stop", session)).text).toMatch(/stopped/);
    expect(session.toolNames).toEqual([]);
    expect(control.status()).toBeUndefined();
    session.close();
    log.close();
  });

  it("refuses agents that cannot take Fry's tools, and starts on Claude Code", async () => {
    const { control, log } = setup();
    const acp: AgentSpec = { id: "opencode", name: "OpenCode", command: "opencode", args: [], source: "known", status: "ready" };
    const claude: AgentSpec = { id: "claude", name: "Claude Agent", command: "claude", args: [], protocol: "claude-code", source: "known", status: "ready" };
    const host: AgentBackendHost = { list: () => [acp, claude], get: (id) => [acp, claude].find((a) => a.id === id), open: async () => Promise.reject(new Error("not in this test")) };
    const on = (spec: AgentSpec) => Session.create({ log, provider: new ScriptedProvider(), model: agentModel(spec), agentBackends: host, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [], mode: "auto" });
    const opencode = on(acp);
    const refused = await control.command("geary", opencode);
    expect(refused).toMatchObject({ level: "warning", text: expect.stringContaining("OpenCode cannot use Fry's own tools") });
    expect(control.running()).toBe(false);
    expect(opencode.toolNames).toEqual([]);
    const viaClaude = on(claude);
    expect((await control.command("geary", viaClaude)).level).toBe("success");
    expect(viaClaude.toolNames).toEqual(expect.arrayContaining(["live_act", "live_look"]));
    await control.command("stop", viaClaude);
    opencode.close();
    viaClaude.close();
    log.close();
  });

  it("stops the model when the user takes over, and follows the terminal to a new session", async () => {
    const { control, make, helper, notices, log } = setup();
    const first = make();
    await control.command("all", first);
    let aborted = 0;
    const abort = first.abort.bind(first);
    first.abort = () => {
      aborted++;
      return abort();
    };
    // Fry is not working: this is the user typing the next request, not taking over (Phase 9 §5).
    helper.emit({ event: "user-input", idleMs: 2 });
    expect(aborted).toBe(0);
    let approvals: { callId: string }[] = [{ callId: "c1" }];
    Object.defineProperty(first, "busy", { configurable: true, get: () => true });
    Object.defineProperty(first, "pendingApprovals", { configurable: true, get: () => approvals });
    // Nor is answering an approval.
    helper.emit({ event: "user-input", idleMs: 2 });
    expect(aborted).toBe(0);
    approvals = [];
    helper.emit({ event: "user-input", idleMs: 2 });
    expect(aborted).toBe(1);
    expect(notices.at(-1)).toMatch(/paused: you used the mouse or keyboard/);
    expect(control.status()).toBe("live · paused (you used the mouse or keyboard) — /live resume");
    expect((await control.command("resume", first)).text).toBe("Live control resumed.");
    const second = make();
    control.switched(first, second);
    expect(first.toolNames).toEqual([]);
    expect(second.toolNames).toContain("live_act");
    // Sharing stopped from GNOME's own indicator: the tools go.
    helper.emit({ event: "input-ended" });
    await new Promise((r) => setTimeout(r, 0));
    expect(second.toolNames).toEqual([]);
    expect(notices.at(-1)).toBe("Live control stopped: screen sharing was stopped from the desktop.");
    first.close();
    second.close();
    log.close();
  });

  it("keeps the portal's restore token private, and forgets it", async () => {
    const { control, make, log, dataDir, provider } = setup();
    const session = make();
    await control.command("geary", session);
    const asked: string[] = [];
    session.subscribe((e: SessionEvent) => {
      if (e.type === "permission.requested") {
        asked.push(e.request.title);
        session.respond(e.request.callId, { decision: "allow-once" });
      }
    });
    // Typing needs input, which on a desktop is the portal's dialog; it returns the token.
    provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "type", ref: "e1", text: "hi" }] } }] }, { text: "typed" });
    await session.prompt("type hi");
    expect(asked).toEqual(['geary: type "hi" into text "To"']);
    expect(statSync(restoreTokenPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(forgetLive(dataDir)).toBe(true);
    expect(forgetLive(dataDir)).toBe(false);
    writeFileSync(restoreTokenPath(dataDir), "old\n");
    await control.close();
    session.close();
    log.close();
  });
});

describe("voice on a terminal (§14.3)", () => {
  it("turns on with live control, sends what is heard, answers approvals by voice, and stops with live", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "fry-live-cli-"));
    dirs.push(dataDir);
    const helper = new FakeHelper([mailApp()]);
    const texts = ["Fry, look at my mail", "yes"];
    const heard: string[] = [];
    const control = liveControl({
      dataDir,
      helper,
      config: { voice: { mode: "wake" } },
      transcriber: () => ({ name: "stand-in", transcribe: async () => texts.shift() ?? "" }),
      heard: (t, i) => heard.push(`${i.kind}: ${t}`),
    });
    const provider = new ScriptedProvider();
    const log = new EventLog(":memory:");
    const session = Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [], mode: "auto" });
    expect((await control.voice("on", session)).text).toMatch(/Start live control first/);
    await control.command("geary", session);
    const on = await control.voice("on", session);
    expect(on.text).toBe('Voice is on, using stand-in. Start with "Fry": "Fry, open the settings". A bare "yes" or "no" answers an approval. Speaking while Fry works holds its next step.');
    expect(helper.listening).toEqual({ source: "default" });
    expect(control.status()).toBe("live · geary · 0 actions · voice");

    // Spoken: an instruction, then "yes" to the Send gate.
    provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "click", ref: "e4" }] } }] }, { text: "Sent." });
    const asked = new Promise<void>((resolve) => session.subscribe((e) => e.type === "permission.requested" && resolve()));
    const wav = Buffer.from("wav").toString("base64");
    helper.emit({ event: "speech-start" });
    helper.emit({ event: "speech-end", ms: 900, wav });
    await asked;
    helper.emit({ event: "speech-start" });
    helper.emit({ event: "speech-end", ms: 400, wav });
    await new Promise<void>((resolve) => {
      const check = () => (session.busy ? setTimeout(check, 5) : resolve());
      check();
    });
    expect(session.events().find((e) => e.type === "user.message")).toMatchObject({ text: "look at my mail" });
    expect(helper.apps_[0]!.state!.sent).toBe(true);
    expect(heard).toEqual(["message: Fry, look at my mail", "approve: yes"]);
    expect((await control.voice("talk", session)).text).toBe("Listening for the next thing you say.");
    expect((await control.voice("open", session)).text).toBe("Voice mode: open.");
    expect((await control.voice("status", session)).text).toBe("Voice is on: open mode, stand-in, 2 heard, the last took 0 ms to read.".replace("0 ms", `${control.voiceControl()!.status().lastSttMs} ms`));
    await control.command("stop", session);
    expect(helper.listening).toBeUndefined();
    expect((await control.voice("status", session)).text).toMatch(/Voice is off/);
    session.close();
    log.close();
  });
});

describe("choosing speech to text", () => {
  it("uses a local program or server first, then OpenAI or Groq keys, and says what is missing", () => {
    const none = () => undefined;
    expect(voiceTranscriber({ command: ["whisper-cli", "-f", "{file}"] }, none).name).toBe("whisper-cli");
    expect(voiceTranscriber({ baseUrl: "http://localhost:8080/v1" }, none).name).toBe("http://localhost:8080/v1 whisper-1");
    expect(voiceTranscriber(undefined, (p) => (p === "groq" ? "g" : undefined)).name).toBe("groq whisper-large-v3-turbo");
    expect(voiceTranscriber(undefined, () => "k").name).toBe("openai gpt-4o-mini-transcribe");
    expect(() => voiceTranscriber(undefined, none)).toThrow(/fry auth set openai` \(or groq\)/);
    expect(() => voiceTranscriber({ backend: "command" }, none)).toThrow(/stt.command is not set/);
  });
});

describe("fry live stats", () => {
  it("counts batches, actions, gates and interruptions from the session log", async () => {
    const { control, make, provider, log } = setup();
    const session = make();
    await control.command("geary", session);
    session.subscribe((e: SessionEvent) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "allow-once" });
    });
    provider.queue(
      { calls: [{ name: "live_look", args: { app: "geary" } }] },
      { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "set", ref: "e1", text: "ada@example.com" }, { do: "wait", ms: 1 }, { do: "click", ref: "e4" }] } }] },
      { calls: [{ name: "live_look", args: { app: "geary", pixels: true } }] },
      { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "set", ref: "e2", text: "Hi", expect: { text: { ref: "e2", equals: "Bye" } } }] } }] },
      { text: "done" },
    );
    await session.prompt("send it");
    const s = liveStats([session.events(), []]);
    expect(s).toMatchObject({ sessions: 1, looks: 2, pixelLooks: 1, batches: 2, actionsAsked: 4, actionsDone: 4, treeActions: 3, pixelActions: 0, failedBatches: 1, unmetExpectations: 1, gatesAsked: 2, gatesAllowed: 2, takeovers: 0, interrupted: 0 });
    expect(s.firstActionMs).toHaveLength(1);
    const text = formatLiveStats(s).join("\n");
    expect(text).toContain("Fry Live in 1 session:");
    expect(text).toContain("2, 2.0 actions each on average");
    expect(text).toContain("100% of actions; 0 at coordinates; 1 of 2 looks with pixels");
    expect(text).toContain("asked first      2 batches, 2 allowed");
    expect(formatLiveStats(liveStats([]))[0]).toMatch(/No live control/);
    await control.close();
    session.close();
    log.close();
  });
});
