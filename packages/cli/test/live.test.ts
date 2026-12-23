import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentBackendHost, type AgentSpec, agentModel, EventLog, Session, type SessionEvent } from "@fry/core";
import { forgetLive, formatLiveStats, liveStats, restoreTokenPath, Routines } from "@fry/live";
import { afterEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { liveControl } from "../src/live-command.js";
import { desktopProject } from "../src/try-command.js";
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
  const routines = new Routines(join(dataDir, "routines"), join(dataDir, "live/ok.json"));
  const control = liveControl({ dataDir, helper, routines, notice: (t) => notices.push(t) });
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const make = () => Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [], mode: "auto" });
  return { dataDir, helper, routines, notices, control, provider, log, make };
};

describe("/watch (Phase 15 §7)", () => {
  it("is shown once, asks what changes, and does it with other words", async () => {
    const t = setup();
    const session = t.make();
    Object.assign(t.helper, { record: async () => ({ ok: true, keys: true }) });
    t.helper.overlay = true;
    expect((await t.control.watch("done", session)).text).toContain("I am not watching");
    expect((await t.control.watch("write to mia", session)).text).toContain("Show me how to write to mia");
    const to = t.helper.apps_[0]!.controls[0]!;
    to.states = ["sensitive", "focused"];
    const click = (role: string, name: string, n: number) => t.helper.emit({ event: "user-click", app: "geary", window: "", button: "left", x: 1, y: 1, chain: [{ role, name, path: [0, 0, n] }] });
    click("text", "To", 0);
    await new Promise((r) => setTimeout(r, 80));
    to.text = "mia";
    click("check box", "Request receipt", 2);
    await new Promise((r) => setTimeout(r, 80));
    let plan = "";
    session.subscribe((e) => {
      if (e.type !== "question.asked") return;
      plan = e.request.plan!;
      queueMicrotask(() => session.answer(e.request.id, [{ choices: [0] }, { choices: [0] }]));
    });
    // The fake mail app is in front; the user said "done" in a terminal.
    t.helper.apps_[0]!.active = false;
    const kept = await t.control.watch("done", session);
    expect(plan).toContain('set text "To" to "mia"');
    expect(kept.text).toContain("Kept as");
    expect(t.routines.get("write-to-mia")!.routine!.needs).toEqual(["to"]);
    expect(t.routines.said("write to Ada")!.values).toEqual({ to: "Ada" });
    // Live control was on for this only.
    expect(t.control.status()).toBeUndefined();
    await t.control.watch("again", session);
    expect((await t.control.watch("cancel", session)).text).toContain("Nothing is kept");
  });
});

describe("routines on a terminal (Phase 15 §7)", () => {
  it("keeps what was just done, does it again without the model, and hands over when something changed", async () => {
    const t = setup();
    const session = t.make();
    session.setMode("full");
    expect((await t.control.routine("weekly", session)).text).toContain("Start live control first");
    await t.control.command("geary", session);
    t.provider.queue(
      { calls: [{ name: "live_look", args: { app: "geary" } }] },
      { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "set", ref: "e1", text: "mia" }, { do: "toggle", ref: "e3", on: true }] } }] },
      { text: "Done." },
    );
    await session.prompt("write to mia");
    // The receipt says what was done on the screen, without what was typed.
    const receipt = session.receipt();
    expect(receipt).toContain("No file was changed.");
    expect(receipt).toContain('geary: 2 steps done\n    · fill in text "To"\n    · turn check box "Request receipt" on');
    expect(receipt.replace("write to mia", "")).not.toContain("mia");
    const kept = await t.control.routine('save weekly when I say write to mia', session);
    expect(kept.text).toContain('1. geary: set text "To" to "mia"');
    expect((await t.control.routine("", session)).text).toBe('weekly — 2 steps, say "write to mia"');

    const app = t.helper.apps_[0]!;
    const calls = t.provider.requests.length;
    app.controls[0]!.text = "";
    app.controls[2]!.states = ["sensitive"];
    expect(await t.control.routine("weekly", session)).toMatchObject({ level: "success", text: "weekly: all 2 steps done." });
    expect([app.controls[0]!.text, app.controls[2]!.states]).toEqual(["mia", ["sensitive", "checked"]]);
    expect(t.provider.requests).toHaveLength(calls);

    app.controls[2]!.name = "Receipt";
    t.provider.queue({ text: "I turned on Receipt." });
    expect((await t.control.routine("weekly", session)).text).toContain("The model goes on from step 2.");
    await session.prompt("and?");
    expect(JSON.stringify(t.provider.requests[calls]!.messages.at(-1))).toContain("stopped after 1 of 2 steps");
    expect((await t.control.command("undo", session)).text).toMatch(/nothing|Taken back/);
    session.close();
    t.log.close();
  }, 15_000);

  it("asks on the session's card before a risky step, and shows a foreign one first", async () => {
    const t = setup();
    const session = t.make();
    await t.control.command("geary", session);
    mkdirSync(join(t.dataDir, "routines"));
    writeFileSync(join(t.dataDir, "routines/mail.yaml"), "name: mail\nsteps:\n  - { app: geary, do: click, find: { role: button, name: Send } }\n");
    await expect(t.control.routine("mail", session)).rejects.toThrow("Read it first: /routine ok mail");
    const answer = (n: number) => {
      const off = session.subscribe((e) => {
        if (e.type !== "question.asked") return;
        asked.push(`${e.request.plan ?? ""}|${e.request.questions[0]!.question}`);
        queueMicrotask(() => session.answer(e.request.id, [{ choices: [n] }]));
        off();
      });
    };
    const asked: string[] = [];
    answer(0);
    expect((await t.control.routine("ok mail", session)).text).toContain("Allowed.");
    answer(1);
    expect((await t.control.routine("mail", session)).text).toContain("The user said no");
    expect(t.helper.apps_[0]!.state!.sent).toBe(false);
    answer(0);
    expect((await t.control.routine("mail", session)).level).toBe("success");
    expect(t.helper.apps_[0]!.state!.sent).toBe(true);
    expect(asked[0]).toContain('1. geary: press button "Send"  (asks you first)|Let Fry do mail when you ask for it?');
    expect(asked[1]).toContain("it sends or publishes something. Go on?");
    expect(t.provider.requests).toHaveLength(0);
    session.close();
    t.log.close();
  });

  it("shows what was done, and keeps what may be done with one app, also while it is off", async () => {
    const t = setup();
    const session = t.make();
    expect((await t.control.command("log", session)).text).toContain("Nothing has been done");
    expect((await t.control.command("apps geary=never", session)).text).toBe("geary: never read or used.");
    await t.control.command("all", session);
    t.provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { text: "I may not." });
    await session.prompt("look");
    expect(JSON.stringify(t.provider.requests.at(-1)!.messages)).toContain("closed to Fry");
    session.close();
    t.log.close();
  });
});

describe("/try (Phase 16)", () => {
  const project = (file: string, text: string) => {
    const dir = mkdtempSync(join(tmpdir(), "fry-try-"));
    dirs.push(dir);
    writeFileSync(join(dir, file), text);
    return dir;
  };

  it("knows a desktop app by what the project depends on", () => {
    for (const [file, text] of [["package.json", '{"devDependencies":{"electron":"^40.0.0"}}'], ["Cargo.toml", '[dependencies]\negui = "0.30"\n'], ["app.py", "import json\nfrom gi.repository import Gtk\n"], ["App.csproj", "<UseWPF>true</UseWPF>"], ["requirements.txt", "PySide6==6.8\n"]] as const) expect([file, desktopProject(project(file, text))]).toEqual([file, true]);
    for (const [file, text] of [["package.json", '{"dependencies":{"react":"19","electron-to-chromium":"1"}}'], ["Cargo.toml", '[dependencies]\nserde = "1"\n'], ["app.py", "import gist\nprint('import tkinter')\n"], ["App.csproj", "<OutputType>Exe</OutputType>"]] as const) expect([file, desktopProject(project(file, text))]).toEqual([file, false]);
  });

  it("gives a desktop app the live tools for this one turn, and takes them away after", async () => {
    const t = setup();
    const session = Session.create({ log: t.log, provider: t.provider, model: TEST_MODEL, cwd: project("app.py", "import tkinter\n"), version: "test", snapshot: () => ({}), instructions: false, tools: [], mode: "full" });
    t.provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { text: "It works." });
    const done = new Promise<void>((r) => session.subscribe((e) => void (e.type === "turn.idle" && r())));
    expect((await t.control.try("the login --app", session)).text).toContain("private desktop");
    await done;
    const asked = JSON.stringify(t.provider.requests[0]!.messages.at(-1));
    expect(asked).toContain("/try the login\\n");
    expect(asked).toContain("a person would: the login.");
    expect(asked).toContain("try_start");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.control.running()).toBe(false);
    expect(session.toolNames).toEqual([]);
    session.close();
    t.log.close();
  });

  it("starts nothing on the screen for a web page, and uses live control when it is on already", async () => {
    const t = setup();
    const session = t.make();
    const turn = () => new Promise<void>((r) => session.subscribe((e) => void (e.type === "turn.idle" && r())));
    t.provider.queue({ text: "Fine." }, { text: "Fine." });
    let done = turn();
    expect((await t.control.try("", session)).text).toBe("Trying it.");
    await done;
    expect(t.control.running()).toBe(false);
    expect(JSON.stringify(t.provider.requests[0]!.messages.at(-1))).toContain("use the page tool");
    await t.control.command("geary", session);
    done = turn();
    await t.control.try("sending a mail", session);
    await done;
    await new Promise((r) => setTimeout(r, 50));
    // The user turned it on, so it stays on.
    expect(t.control.running()).toBe(true);
    expect(JSON.stringify(t.provider.requests[1]!.messages.at(-1))).toContain("on the user's own desktop");
    session.close();
    t.log.close();
  });
});

describe("live control on a terminal", () => {
  it("starts on /live <apps>, adds the tools and the prompt section, and takes them away on stop", async () => {
    const { control, make, provider, log } = setup();
    const session = make();
    expect((await control.command("pause", session)).text).toMatch(/off/);
    expect((await control.command("", session)).text).toMatch(/Name the apps/);
    const started = await control.command("geary", session);
    expect(started.level).toBe("success");
    expect(started.text).toContain("Fry Live is on for geary");
    expect(session.toolNames).toEqual(["live_act", "live_apps", "live_look", "live_routine"]);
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
