import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, Session, type SessionOptions } from "@fry/core";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { createFryAcpAgent } from "../../cli/src/acp-server.js";
import { topLevel, type WorkerHost } from "../../cli/src/worker.js";
import { FryClient, spawnFry } from "../src/client.js";
import { applyUpdate, type ChatState, emptyState } from "../src/state.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("the view's state (Phase 7 §11)", () => {
  it("joins chunks into messages and tool calls into cards", () => {
    const s: ChatState = emptyState("/w");
    applyUpdate(s, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "fix it" } });
    applyUpdate(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } });
    applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Look" } });
    applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ing." } });
    applyUpdate(s, { sessionUpdate: "tool_call", toolCallId: "c1", title: "Write a.txt", kind: "edit", status: "pending" });
    applyUpdate(s, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "diff", path: "/w/a.txt", oldText: null, newText: "hi" }] });
    applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } });
    applyUpdate(s, { sessionUpdate: "plan", entries: [{ content: "Write", status: "completed" }] });
    applyUpdate(s, { sessionUpdate: "current_mode_update", currentModeId: "plan" });
    expect(s.items.map((i) => i.kind)).toEqual(["user", "agent", "tool", "agent"]);
    expect(s.items[1]).toMatchObject({ text: "Looking.", thought: "Hmm" });
    expect(s.items[2]).toMatchObject({ title: "Write a.txt", status: "completed", content: [{ type: "diff", path: "/w/a.txt", oldText: null, newText: "hi" }] });
    expect(s.plan).toEqual([{ content: "Write", status: "completed" }]);
    expect(s.mode).toBe("plan");
  });

  it("starts a new reply when thinking follows text", () => {
    const s = emptyState("/w");
    applyUpdate(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "One." } });
    applyUpdate(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "next" } });
    expect(s.items).toHaveLength(2);
  });
});

/** Fry's ACP agent in this process, on a scripted model, in a temporary folder. */
function inProcess(provider = new ScriptedProvider()) {
  const cwd = mkdtempSync(join(tmpdir(), "fry-vsc-"));
  const log = new EventLog(":memory:");
  const opened: Session[] = [];
  const base = (dir: string): SessionOptions => ({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, jobPollMs: 0, spillRoot: join(dir, ".spill") });
  const host: WorkerHost = {
    version: "test",
    defaultCwd: cwd,
    async open(req) {
      const session = Session.create({ ...base(req.cwd), ...(req.mode ? { mode: req.mode } : {}) });
      opened.push(session);
      return { session, cwd: req.cwd, extensions: { commands: [], skills: [], report: () => "" }, workflow: { base: base(req.cwd), cwd: req.cwd, configDir: cwd, trusted: true, agents: [] }, dispose: async () => session.close() };
    },
    findSession: (id) => log.findSession(id),
    listSessions: (d, limit = 20) => topLevel(log, d, limit),
  };
  cleanup.push(() => {
    for (const s of opened) s.close();
    log.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, host };
}

describe("the extension's ACP client", () => {
  it("asks before a write and goes on when the card's option is picked", async () => {
    const { cwd, host } = inProcess(new ScriptedProvider().queue({ text: "Writing.", calls: [{ name: "write", args: { path: "a.txt", content: "hello" } }] }, { text: "Done." }));
    const asked: string[] = [];
    const client = new FryClient({ cwd, connect: () => ({ stream: createFryAcpAgent(host), close: () => {} }), onChange: () => {}, onPermission: (r) => void asked.push(r.title) });
    cleanup.push(() => client.dispose());
    await client.start();
    expect(client.state).toMatchObject({ status: "ready", mode: "ask" });
    expect(client.state.modes.map((m) => m.id)).toContain("plan");
    const turn = client.prompt("make a.txt");
    await until(() => client.state.permissions.length === 1);
    const req = client.state.permissions[0]!;
    expect(asked).toHaveLength(1);
    expect(client.state.items.find((i) => i.kind === "tool")).toMatchObject({ toolKind: "edit" });
    client.answer(req.id, req.options.find((o) => o.kind === "allow_once")!.optionId);
    await turn;
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("hello");
    expect(client.state.busy).toBe(false);
    expect(client.state.permissions).toEqual([]);
    const tool = client.state.items.find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ status: "completed" });
    expect(client.state.items.at(-1)).toMatchObject({ kind: "agent", text: "Done." });
  });

  it("drives a real `fry acp` process on the demo model", async () => {
    const home = mkdtempSync(join(tmpdir(), "fry-vsc-home-"));
    const cwd = mkdtempSync(join(tmpdir(), "fry-vsc-work-"));
    writeFileSync(join(cwd, "README.md"), "# Demo\n");
    const main = resolve(import.meta.dirname, "../../cli/dist/main.js");
    const client = new FryClient({ cwd, connect: () => spawnFry(process.execPath, ["--model", "demo"], cwd, { ...process.env, FRY_HOME: home }, [main]), onChange: () => {} });
    cleanup.push(() => {
      client.dispose();
      rmSync(home, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    });
    await client.start();
    expect(client.state.status).toBe("ready");
    await client.prompt("hello");
    const reply = client.state.items.filter((i) => i.kind === "agent").map((i) => (i.kind === "agent" ? i.text : "")).join("");
    expect(reply).toContain("demo");
  }, 30_000);

  it("is not marked failed when the agent it replaced exits late", async () => {
    const { cwd, host } = inProcess();
    const exits: (() => void)[] = [];
    const client = new FryClient({
      cwd,
      connect: () => ({ stream: createFryAcpAgent(host), close: () => {}, exited: new Promise((r) => exits.push(() => r({ code: 0, stderr: "" }))) }),
      onChange: () => {},
    });
    cleanup.push(() => client.dispose());
    await client.start();
    await client.restart();
    exits[0]!();
    await new Promise((r) => setTimeout(r, 20));
    expect(client.state.status).toBe("ready");
    expect(client.state.items.filter((i) => i.kind === "notice")).toEqual([]);
    // The current agent exiting is still reported.
    exits[1]!();
    await until(() => client.state.status === "failed");
    expect(client.state.items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
  });

  it("says plainly when fry cannot be started", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fry-vsc-none-"));
    const client = new FryClient({ cwd, connect: () => spawnFry(join(cwd, "no-such-fry"), [], cwd), onChange: () => {} });
    cleanup.push(() => {
      client.dispose();
      rmSync(cwd, { recursive: true, force: true });
    });
    await client.start();
    expect(client.state.status).toBe("failed");
    expect(client.state.items.at(-1)).toMatchObject({ kind: "notice", level: "error" });
    expect((client.state.items.at(-1) as { text: string }).text).toMatch(/fry\.path/);
  });
});
