import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EventLog, Session, type SessionOptions } from "@fry/core";
import { afterEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import type { GuiHost } from "../src/serve/host.js";
import { liveControl } from "../src/live-command.js";
import { remoteControl } from "../src/serve/remote.js";
import { GuiServer } from "../src/serve/server.js";

interface SseEvent {
  event: string;
  id?: string;
  data: any;
}

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function setup(kind: "serve" | "remote" = "serve", extra: Partial<GuiHost> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fry-gui-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const staticDir = join(dir, "public");
  mkdirSync(staticDir);
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Fry</title>");
  writeFileSync(join(staticDir, "app.js"), "console.log('fry')");
  const log = new EventLog(join(dir, "fry.db"));
  const provider = new ScriptedProvider();
  const base = (folder: string): SessionOptions => ({ log, provider, model: TEST_MODEL, cwd: folder, version: "test", snapshot: () => ({ cwd: folder }), instructions: false, jobPollMs: 0, questions: "normal" });
  const handle = (session: Session, folder: string) => ({ session, cwd: folder, commands: [], skills: [], dispose: async () => session.close() });
  const fixed = kind === "remote" ? Session.create(base(cwd)) : undefined;
  const host: GuiHost = {
    kind,
    version: "9.9.9",
    defaultCwd: cwd,
    log,
    provider,
    ...(kind === "serve"
      ? {
          async open(req: { cwd: string; resumeId?: string; mode?: string }) {
            const options = { ...base(req.cwd), ...(req.mode ? { mode: req.mode as SessionOptions["mode"] } : {}) };
            const session = req.resumeId ? Session.resume(req.resumeId, options) : Session.create(options);
            return handle(session, req.cwd);
          },
        }
      : { fixed: () => handle(fixed!, cwd) }),
    ...extra,
  };
  const server = new GuiServer(host, { staticDir, token: "t".repeat(43) });
  cleanup.push(async () => {
    await server.stop();
    fixed?.close();
    log.close();
  });
  return { server, log, provider, cwd, dir, base, fixed };
}

async function started(s: ReturnType<typeof setup>) {
  await s.server.start();
  const { port } = s.server.address;
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ token: s.server.token }) });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const api = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const res = await fetch(`${origin}/api/${path}`, {
      method,
      headers: { cookie, origin, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { origin, cookie, api, login, port };
}

/** Read an event stream into a list, until the test ends. */
function listen(origin: string, cookie: string, path: string, headers: Record<string, string> = {}) {
  const events: SseEvent[] = [];
  const controller = new AbortController();
  cleanup.push(() => controller.abort());
  const done = (async () => {
    const res = await fetch(`${origin}/api/${path}`, { headers: { cookie, ...headers }, signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const e: Partial<SseEvent> = {};
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) e.event = line.slice(7);
          else if (line.startsWith("id: ")) e.id = line.slice(4);
          else if (line.startsWith("data: ")) e.data = JSON.parse(line.slice(6));
        }
        if (e.event) events.push(e as SseEvent);
      }
    }
  })().catch(() => {});
  const waitFor = async (pred: (e: SseEvent) => boolean, ms = 4000): Promise<SseEvent> => {
    const start = Date.now();
    for (;;) {
      const hit = events.find(pred);
      if (hit) return hit;
      if (Date.now() - start > ms) throw new Error(`timed out; saw: ${events.map((e) => `${e.event}:${e.data?.type ?? ""}`).join(", ")}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  return { events, waitFor, done };
}

describe("GUI server: access (Phase 7 §3)", () => {
  it("needs the token, its own Host, and its own Origin for changes", async () => {
    const s = setup();
    const { origin, cookie, api, login, port } = await started(s);
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict; Path=\//);

    expect((await fetch(`${origin}/api/info`)).status).toBe(401);
    expect((await api("info")).status).toBe(200);
    // DNS rebinding: another name pointing at this port.
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/info", headers: { cookie, host: `evil.example:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(rebound).toBe(421);
    // A page on another site, with the cookie the browser would add.
    const cross = await fetch(`${origin}/api/sessions`, { method: "POST", headers: { cookie, origin: "http://evil.example", "content-type": "application/json" }, body: "{}" });
    expect(cross.status).toBe(403);
    const noOrigin = await fetch(`${origin}/api/sessions`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    // Scripts use a bearer token instead.
    expect((await fetch(`${origin}/api/info`, { headers: { authorization: `Bearer ${s.server.token}` } })).status).toBe(200);
    expect((await fetch(`${origin}/api/info`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    // A wrong token at login.
    const bad = await fetch(`${origin}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ token: "x" }) });
    expect(bad.status).toBe(401);
  });

  it("serves the client's files with a strict policy, and nothing outside its folder", async () => {
    const s = setup();
    writeFileSync(join(s.dir, "secret.txt"), "do not serve");
    const { origin } = await started(s);
    const page = await fetch(`${origin}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toMatch(/default-src 'self'; script-src 'self'/);
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await (await fetch(`${origin}/app.js`)).text()).toContain("fry");
    for (const path of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/../secret.txt", "/a/../../secret.txt"]) {
      const res = await fetch(`${origin}${path}`);
      expect(await res.text(), path).not.toContain("do not serve");
    }
  });
});

describe("GUI server: sessions and the event stream (§2)", () => {
  it("opens a session, streams a reply, and resumes the stream after a seq", async () => {
    const s = setup();
    const { origin, cookie, api } = await started(s);
    const opened = await api("sessions", { cwd: s.cwd });
    expect(opened.status).toBe(200);
    const id = opened.body.sessionId as string;
    const stream = listen(origin, cookie, `sessions/${id}/events`);
    const first = await stream.waitFor((e) => e.event === "state");
    expect(first.data).toMatchObject({ sessionId: id, writable: true, busy: false, mode: "ask", model: "test/scripted" });

    s.provider.queue({ thinking: "hmm", text: "Hello there, friend." });
    expect((await api(`sessions/${id}/prompt`, { text: "hi" })).status).toBe(200);
    await stream.waitFor((e) => e.event === "logged" && e.data.type === "turn.ended");
    const user = stream.events.find((e) => e.event === "logged" && e.data.type === "user.message")!;
    expect(user.data.text).toBe("hi");
    const text = stream.events.filter((e) => e.event === "delta" && e.data.kind === "text").map((e) => e.data.text).join("");
    expect(text).toBe("Hello there, friend.");
    const assistant = stream.events.find((e) => e.event === "logged" && e.data.type === "assistant.message")!;
    expect(Number(assistant.id)).toBeGreaterThan(Number(user.id));

    // A second browser that saw up to the user message gets only what came after.
    const later = listen(origin, cookie, `sessions/${id}/events`, { "last-event-id": user.id! });
    await later.waitFor((e) => e.event === "state");
    const logged = later.events.filter((e) => e.event === "logged");
    expect(logged[0]!.data.type).not.toBe("user.message");
    expect(logged.every((e) => Number(e.id) > Number(user.id))).toBe(true);
    expect(logged.some((e) => e.data.type === "assistant.message")).toBe(true);
  });

  it("asks before a command and runs it after the browser allows it", async () => {
    const s = setup();
    const { origin, cookie, api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const stream = listen(origin, cookie, `sessions/${id}/events`);
    await stream.waitFor((e) => e.event === "state");
    s.provider.queue({ calls: [{ name: "bash", args: { command: "touch made-by-gui.txt" } }] }, { text: "Done." });
    await api(`sessions/${id}/prompt`, { text: "make a file" });
    const asked = await stream.waitFor((e) => e.event === "live" && e.data.type === "permission.requested");
    const callId = asked.data.request.callId as string;
    const state = await api(`sessions/${id}/state`);
    expect(state.body.approvals.map((a: { callId: string }) => a.callId)).toEqual([callId]);
    expect(existsSync(join(s.cwd, "made-by-gui.txt"))).toBe(false);

    expect((await api(`sessions/${id}/respond`, { callId, decision: "allow-once" })).status).toBe(200);
    await stream.waitFor((e) => e.event === "logged" && e.data.type === "tool.result");
    await stream.waitFor((e) => e.event === "logged" && e.data.type === "turn.ended");
    expect(existsSync(join(s.cwd, "made-by-gui.txt"))).toBe(true);
    // Answering twice is refused, not repeated.
    expect((await api(`sessions/${id}/respond`, { callId, decision: "allow-once" })).status).toBe(409);
  });

  it("shows questions and waiting messages, answers them, and gives messages back", async () => {
    const s = setup();
    const { origin, cookie, api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const stream = listen(origin, cookie, `sessions/${id}/events`);
    await stream.waitFor((e) => e.event === "state");
    s.provider.queue({ calls: [{ name: "ask_user", args: { questions: [{ question: "Which?", options: [{ label: "A" }, { label: "B" }] }] } }] }, { text: "a slow reply that takes a while to write out", delayMs: 40 });
    await api(`sessions/${id}/prompt`, { text: "go" });
    const asked = await stream.waitFor((e) => e.event === "live" && e.data.type === "question.asked");
    expect((await api(`sessions/${id}/state`)).body.questions).toHaveLength(1);
    const answer = { id: asked.data.request.id, answers: [{ choices: [1, "x"], text: "  " }] };
    expect((await api(`sessions/${id}/answer`, answer)).status).toBe(200);
    expect((await api(`sessions/${id}/answer`, answer)).status).toBe(409);
    const result = await stream.waitFor((e) => e.event === "logged" && e.data.type === "tool.result");
    expect(result.data.content).toBe("Which?\n→ B");
    await api(`sessions/${id}/prompt`, { text: "one" });
    await api(`sessions/${id}/prompt`, { text: "/next two" });
    const { waiting } = (await api(`sessions/${id}/state`)).body;
    expect(waiting).toMatchObject([{ text: "one", steer: true }, { text: "two", steer: false }]);
    expect((await api(`sessions/${id}/take-back`, { id: waiting[0].id })).body).toEqual({ text: "one" });
    expect((await api(`sessions/${id}/take-back`, { id: waiting[0].id })).status).toBe(409);
    expect((await api(`sessions/${id}/abort`, {})).body).toEqual({ returned: ["two"] });
  });

  it("runs the TUI's commands and returns text or the view to open (§6)", async () => {
    const s = setup();
    const { api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const cmd = async (line: string) => (await api(`sessions/${id}/prompt`, { text: line })).body;
    expect((await cmd("/help")).text).toMatch(/\/model\s+Pick a model/);
    expect((await cmd("/usage")).text).toMatch(/Cache hit rate/);
    expect((await cmd("/context")).text).toMatch(/\S/);
    expect(await cmd("/model")).toEqual({ open: "model" });
    expect(await cmd("/sessions")).toEqual({ open: "sessions" });
    expect(await cmd("/thinking")).toEqual({ toggle: "thinking" });
    expect((await cmd("/mode sideways")).level).toBe("warning");
    await cmd("/mode auto-edit");
    expect((await api(`sessions/${id}/state`)).body.mode).toBe("auto-edit");
    await api(`sessions/${id}/settings`, { effort: "high" });
    expect((await api(`sessions/${id}/state`)).body.effort).toBe("high");
    expect((await cmd("/nonsense")).text).toMatch(/Unknown command/);
    const list = (await api(`sessions/${id}/commands`)).body as { name: string }[];
    expect(list.map((c) => c.name)).toEqual(expect.arrayContaining(["help", "model", "rewind", "compact", "delegate"]));
  });

  it("starts live control from the GUI and shows it in that session's status bar (Phase 8 §14.5)", async () => {
    const helper = new FakeHelper([mailApp()]);
    const liveDir = mkdtempSync(join(tmpdir(), "fry-gui-live-"));
    const live = liveControl({ dataDir: liveDir, helper });
    const s = setup("serve", { live });
    const { api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const other = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const cmd = async (sid: string, line: string) => (await api(`sessions/${sid}/prompt`, { text: line })).body;
    expect((await cmd(id, "/live geary")).text).toMatch(/^Fry Live is on for geary/);
    expect((await api(`sessions/${id}/state`)).body.live).toBe("live · geary · 0 actions");
    expect((await api(`sessions/${other}/state`)).body.live).toBeUndefined();
    expect((await cmd(other, "/live files")).text).toBe("Live control is on in another session. /live stop there, or here, first.");
    expect((await cmd(id, "/voice")).text).toMatch(/Voice is off/);
    expect((await cmd(other, "/live stop")).text).toMatch(/stopped/);
    expect((await api(`sessions/${id}/state`)).body.live).toBeUndefined();
    expect((await api(`sessions/${id}/commands`)).body.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(["live", "voice"]));
  });

  it("refuses to open sessions from the TUI's /remote window, and drives the TUI's own", async () => {
    const s = setup("remote");
    const { api, origin, cookie } = await started(s);
    expect((await api("sessions", { cwd: s.cwd })).status).toBe(403);
    const info = (await api("info")).body;
    expect(info).toMatchObject({ kind: "remote", canOpen: false, fixed: s.fixed!.id });
    const opened = await api(`sessions/${s.fixed!.id}/open`, {});
    expect(opened.body).toEqual({ sessionId: s.fixed!.id, writable: true });
    const stream = listen(origin, cookie, `sessions/${s.fixed!.id}/events`);
    await stream.waitFor((e) => e.event === "state");
    // A message typed in the terminal shows in the browser.
    s.provider.queue({ text: "from the terminal" });
    void s.fixed!.prompt("typed in the TUI");
    await stream.waitFor((e) => e.event === "logged" && e.data.type === "user.message" && e.data.text === "typed in the TUI");
    expect(s.server.viewers()).toBe(1);
  });
});

describe("GUI server: one writer per session (§4)", () => {
  it("shows a session open in another Fry read-only, and follows what it writes", async () => {
    const s = setup();
    const { api, origin, cookie } = await started(s);
    const other = Session.create(s.base(s.cwd));
    const id = other.id;
    other.close();
    const db = new DatabaseSync(s.log.path);
    db.prepare("INSERT OR REPLACE INTO session_leases (session_id, holder, pid, host, heartbeat_at) VALUES (?, 'tui', 1, ?, ?)").run(id, hostname(), Date.now());
    db.close();

    const opened = await api(`sessions/${id}/open`, {});
    expect(opened.body).toEqual({ sessionId: id, writable: false });
    const stream = listen(origin, cookie, `sessions/${id}/events`);
    const state = await stream.waitFor((e) => e.event === "state");
    expect(state.data).toMatchObject({ writable: false, holder: { pid: 1 } });
    expect((await api(`sessions/${id}/prompt`, { text: "hi" })).status).toBe(409);

    // The other process writes; the follower passes it on.
    const otherLog = new EventLog(s.log.path);
    otherLog.append(id, { type: "user.message", text: "typed in the other Fry" });
    otherLog.close();
    await stream.waitFor((e) => e.event === "logged" && e.data.text === "typed in the other Fry", 3000);
    // Taking over is refused while the other holds it.
    expect((await api(`sessions/${id}/open`, { takeover: true })).status).toBe(409);
  });

  it("lists sessions with which are open here and which elsewhere", async () => {
    const s = setup();
    const { api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    s.log.setTitle(id, "first");
    const listed = (await api("sessions")).body.sessions as { id: string; live: boolean }[];
    expect(listed.find((r) => r.id === id)?.live).toBe(true);
  });
});

describe("GUI server: workflows (§8)", () => {
  it("validates YAML with problems located by line", async () => {
    const s = setup();
    const { api } = await started(s);
    const id = (await api("sessions", { cwd: s.cwd })).body.sessionId as string;
    const good = await api(`sessions/${id}/workflows/validate`, { text: "name: fix\nsteps:\n  - id: plan\n    prompt: plan it\n  - id: test\n    prompt: test it\n" });
    expect(good.body.ok).toBe(true);
    expect(good.body.steps.map((n: { id: string }) => n.id)).toEqual(["plan", "test"]);
    const bad = await api(`sessions/${id}/workflows/validate`, { text: "name: fix\nsteps:\n  - id: plan\n    prompt: plan it\n  - id: oops\n    nonsense: 1\n" });
    expect(bad.body.ok).toBe(false);
    expect(bad.body.problems.some((p: { line?: number }) => p.line === 5 || p.line === 6)).toBe(true);
  });
});

describe("GUI server: /remote from the TUI (§9)", () => {
  it("serves the terminal's session, counts viewers, follows a session switch and stops", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-remote-"));
    const log = new EventLog(join(dir, "fry.db"));
    const provider = new ScriptedProvider();
    const options: SessionOptions = { log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, jobPollMs: 0 };
    let tui = Session.create(options);
    const remote = remoteControl({ version: "test", defaultCwd: dir, log, provider }, () => tui, (s) => ({ session: s, cwd: dir, commands: [], skills: [] }));
    cleanup.push(async () => {
      await remote.stop();
      tui.close();
      log.close();
    });
    const { url, host } = await remote.start({});
    expect(host).toBe("127.0.0.1");
    expect(remote.running()).toBe(true);
    const origin = new URL(url).origin;
    const token = /#k=(.+)$/.exec(url)![1]!;
    const login = await fetch(`${origin}/api/login`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ token }) });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    const info = (await (await fetch(`${origin}/api/info`, { headers: { cookie } })).json()) as { kind: string; fixed: string };
    expect(info).toMatchObject({ kind: "remote", fixed: tui.id });

    const stream = listen(origin, cookie, `sessions/${tui.id}/events`);
    await waitFor(() => remote.viewers() === 1);
    // A message typed in the browser reaches the terminal's own Session object.
    provider.queue({ text: "From the browser." });
    const seen = new Promise<void>((resolve) => tui.subscribe((e) => e.type === "turn.idle" && resolve()));
    await fetch(`${origin}/api/sessions/${tui.id}/prompt`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify({ text: "hello from the phone" }) });
    await seen;
    expect(tui.events().some((e) => e.type === "user.message" && e.text === "hello from the phone")).toBe(true);

    // The terminal starts a new session: the browser is told to follow.
    const previous = tui.id;
    tui.close();
    tui = Session.create(options);
    remote.switched(previous, tui);
    await waitFor(() => stream.events.some((e) => e.event === "switched" && e.data.to === tui.id));

    await remote.stop();
    expect(remote.running()).toBe(false);
    await expect(fetch(`${origin}/api/info`, { headers: { cookie } })).rejects.toThrow();
  });
});

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}
