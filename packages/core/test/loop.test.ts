import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AnyTool,
  builtinTools,
  EventLog,
  type LoggedEvent,
  projectConversation,
  Redactor,
  Session,
  type SessionEvent,
  type SessionOptions,
  SYSTEM_PROMPT,
  toolSchemas,
} from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "fry-loop-"));
}

/** A test tool that waits, honours aborts, and records the order it ran in. */
function slowTool(order: string[]): AnyTool {
  return {
    name: "slow",
    kind: "read",
    description: "Wait, then echo.",
    parameters: { type: "object", properties: { ms: { type: "integer" }, tag: { type: "string" } }, required: ["ms", "tag"] },
    describe: (args: { tag: string }) => ({ subject: args.tag, paths: [], title: `slow ${args.tag}` }),
    execute: (args: { ms: number; tag: string }, ctx) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => {
          order.push(args.tag);
          resolve({ content: `done ${args.tag}` });
        }, args.ms);
        ctx.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve({ content: `stopped ${args.tag}`, isError: true });
        });
      }),
  };
}

function setup(over: Partial<SessionOptions> = {}) {
  const cwd = over.cwd ?? tempDir();
  const provider = (over.provider as ScriptedProvider | undefined) ?? new ScriptedProvider();
  const log = new EventLog(":memory:");
  const opts: SessionOptions = {
    log,
    provider,
    model: TEST_MODEL,
    cwd,
    version: "test",
    snapshot: () => ({ cwd, date: "2026-12-15" }),
    instructions: false,
    spillRoot: join(cwd, ".spill"),
    redactor: new Redactor({}),
    ...over,
  };
  const session = Session.create(opts);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { cwd, log, provider, session, seen, opts };
}

const types = (events: readonly { type: string }[]) => events.map((e) => e.type);
const results = (events: LoggedEvent[]) => events.filter((e) => e.type === "tool.result");

/** Every tool call in the log has exactly one result, so the conversation is valid for any provider. */
function expectBalanced(events: LoggedEvent[]): void {
  const calls = events.flatMap((e) => (e.type === "assistant.message" ? e.parts.filter((p) => p.type === "toolCall").map((p) => p.id) : []));
  const done = results(events).map((e) => (e.type === "tool.result" ? e.callId : ""));
  expect(done.sort()).toEqual([...calls].sort());
}

describe("agent loop", () => {
  it("runs tools and calls the model again until it answers", async () => {
    const { cwd, session, provider } = setup();
    writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\n");
    provider.queue({ text: "Reading it.", calls: [{ name: "read", args: { path: "notes.txt" } }] }, { text: "It has two lines." });
    await session.prompt("what is in notes.txt?");

    expect(types(session.events())).toEqual([
      "session.started",
      "context.snapshot",
      "user.message",
      "assistant.message",
      "tool.result",
      "assistant.message",
      "turn.ended",
    ]);
    const second = provider.requests[1]!;
    const tool = second.messages.find((m) => m.role === "tool");
    expect(tool).toMatchObject({ role: "tool", name: "read", isError: false });
    expect(tool?.role === "tool" && tool.content).toContain("1\talpha");
    expect(second.tools?.map((t) => t.name)).toEqual(["bash", "edit", "glob", "grep", "job", "read", "session_search", "task", "todo", "web_fetch", "write"]);
  });

  it("starts a tool before the reply ends and commits results in call order", async () => {
    const order: string[] = [];
    const { session, provider, seen } = setup({ tools: [slowTool(order)] });
    provider.queue(
      { calls: [{ name: "slow", args: { ms: 80, tag: "first" } }, { name: "slow", args: { ms: 5, tag: "second" } }], tailDelayMs: 40 },
      { text: "ok" },
    );
    await session.prompt("go");

    // The fast second call finished first, but results are logged in the order the model asked.
    expect(order).toEqual(["second", "first"]);
    expect(results(session.events()).map((e) => e.type === "tool.result" && e.content)).toEqual(["done first", "done second"]);
    // Eager start: the first tool started before the assistant message was recorded.
    const seenTypes = types(seen);
    expect(seenTypes.indexOf("tool.started")).toBeLessThan(seenTypes.indexOf("assistant.message"));
  });

  it("asks before editing in ask mode, and records the decision", async () => {
    const { cwd, session, provider, seen } = setup();
    writeFileSync(join(cwd, "a.txt"), "one\n");
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "allow-once" });
    });
    provider.queue(
      { calls: [{ name: "read", args: { path: "a.txt" } }] },
      { calls: [{ name: "edit", args: { path: "a.txt", old_string: "one", new_string: "two" } }] },
      { text: "done" },
    );
    await session.prompt("change it");

    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("two\n");
    const request = seen.find((e) => e.type === "permission.requested");
    expect(request?.type === "permission.requested" && request.request).toMatchObject({ tool: "edit", title: "Edit a.txt", suggestedRule: "edit(a.txt)" });
    expect(request?.type === "permission.requested" && request.request.detail).toContain("+ two");
    const decided = session.events().find((e) => e.type === "permission.decided");
    expect(decided).toMatchObject({ decision: "allow", by: "user", name: "edit" });
  });

  it("passes the user's feedback back when they decline", async () => {
    const { session, provider } = setup();
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "deny", feedback: "use pnpm instead" });
    });
    provider.queue({ calls: [{ name: "bash", args: { command: "npm install left-pad" } }] }, { text: "ok" });
    await session.prompt("install it");
    const result = results(session.events())[0];
    expect(result).toMatchObject({ isError: true });
    expect(result?.type === "tool.result" && result.content).toContain("use pnpm instead");
  });

  it("allow for the session covers the same call later without asking", async () => {
    const { session, provider, seen } = setup();
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "allow-session" });
    });
    provider.queue(
      { calls: [{ name: "bash", args: { command: "touch x.txt" } }] },
      { calls: [{ name: "bash", args: { command: "touch y.txt" } }] },
      { text: "done" },
    );
    await session.prompt("touch both");
    expect(seen.filter((e) => e.type === "permission.requested")).toHaveLength(1);
    expect(session.allowedThisSession).toEqual(["bash(touch*)"]);
    const decisions = session.events().filter((e) => e.type === "permission.decided");
    expect(decisions.map((e) => e.type === "permission.decided" && e.by)).toEqual(["user", "rule"]);
  });

  it("refuses edits in plan mode and hard-floor commands in full mode", async () => {
    const plan = setup({ mode: "plan" });
    plan.provider.queue({ calls: [{ name: "write", args: { path: "new.txt", content: "x" } }] }, { text: "ok" });
    await plan.session.prompt("write it");
    expect(results(plan.session.events())[0]).toMatchObject({ isError: true });
    expect(plan.session.events().find((e) => e.type === "permission.decided")).toMatchObject({ decision: "deny", by: "mode" });

    const full = setup({ mode: "full" });
    full.provider.queue({ calls: [{ name: "bash", args: { command: "rm -rf ~" } }] }, { text: "ok" });
    await full.session.prompt("clean up");
    const r = results(full.session.events())[0];
    expect(r?.type === "tool.result" && r.content).toMatch(/never allowed/);
    expect(full.session.events().find((e) => e.type === "permission.decided")).toMatchObject({ decision: "deny", by: "floor" });
  });

  it("switching to full mode answers a pending approval", async () => {
    const { session, provider } = setup();
    session.subscribe((e) => {
      if (e.type === "permission.requested") setTimeout(() => session.setMode("full"), 5);
    });
    provider.queue({ calls: [{ name: "bash", args: { command: "echo approved-by-mode" } }] }, { text: "ok" });
    await session.prompt("run it");
    const r = results(session.events())[0];
    expect(r?.type === "tool.result" && r.content).toContain("approved-by-mode");
    expect(session.pendingApprovals).toHaveLength(0);
  });

  it("interrupting while a call waits for approval leaves a valid, resumable session", async () => {
    const { session, provider } = setup();
    session.subscribe((e) => {
      if (e.type === "permission.requested") setTimeout(() => session.abort(), 5);
    });
    provider.queue({ calls: [{ name: "bash", args: { command: "touch z" } }] });
    await session.prompt("do it");
    const events = session.events();
    expectBalanced(events);
    expect(results(events)[0]?.type === "tool.result" && results(events)[0]).toMatchObject({ isError: true, content: expect.stringMatching(/Interrupted/) });
    expect(session.pendingApprovals).toHaveLength(0);

    provider.queue({ text: "carrying on" });
    await session.prompt("never mind");
    const last = session.events().filter((e) => e.type !== "turn.ended").at(-1);
    expect(last?.type === "assistant.message" && last.stopReason).toBe("stop");
    expect(projectConversation(session.events()).map((m) => m.role)).toEqual(["user", "assistant", "tool", "user", "assistant"]);
  });

  it("interrupting a running tool stops it and records a result", async () => {
    const order: string[] = [];
    const { session, provider } = setup({ tools: [slowTool(order)] });
    session.subscribe((e) => {
      if (e.type === "tool.started") setTimeout(() => session.abort(), 10);
    });
    provider.queue({ calls: [{ name: "slow", args: { ms: 5000, tag: "long" } }] });
    const t0 = Date.now();
    await session.prompt("wait");
    expect(Date.now() - t0).toBeLessThan(1000);
    expectBalanced(session.events());
    expect(results(session.events())[0]).toMatchObject({ content: "stopped long", isError: true });
  });

  it("delivers a message typed mid-turn before the next model call", async () => {
    const order: string[] = [];
    const { session, provider } = setup({ tools: [slowTool(order)] });
    provider.queue({ calls: [{ name: "slow", args: { ms: 30, tag: "a" } }] }, { text: "adjusted" });
    const done = session.prompt("start");
    await new Promise((r) => setTimeout(r, 5));
    void session.prompt("actually, also check b");
    await done;

    const second = provider.requests[1]!;
    expect(second.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(second.messages.at(-1)).toEqual({ role: "user", text: expect.stringMatching(/^<sent-while-working>.*\n\nactually, also check b$/) });
    expect(provider.requests).toHaveLength(2);
  });

  it("nudges after three identical calls and stops at six", async () => {
    const order: string[] = [];
    const { session, provider } = setup({ tools: [slowTool(order)] });
    const same = { calls: [{ name: "slow", args: { ms: 1, tag: "x" } }] };
    provider.queue(same, same, same, same, same, same, { text: "never reached" });
    await session.prompt("loop");
    const contents = results(session.events()).map((e) => (e.type === "tool.result" ? e.content : ""));
    expect(contents).toHaveLength(6);
    expect(contents[1]).not.toMatch(/Try a different approach/);
    expect(contents[2]).toMatch(/call number 3/);
    expect(session.events().filter((e) => e.type !== "turn.ended").at(-1)).toMatchObject({ type: "notice", level: "warning" });
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "repeated" });
    expect(provider.requests).toHaveLength(6);
  });

  it("stops at the step cap", async () => {
    const order: string[] = [];
    const { session, provider } = setup({ tools: [slowTool(order)], maxSteps: 2 });
    provider.queue({ calls: [{ name: "slow", args: { ms: 1, tag: "a" } }] }, { calls: [{ name: "slow", args: { ms: 1, tag: "b" } }] });
    await session.prompt("go");
    expect(provider.requests).toHaveLength(2);
    expect(session.events().filter((e) => e.type !== "turn.ended").at(-1)).toMatchObject({ type: "notice", text: expect.stringMatching(/2 steps/) });
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "step-limit" });
  });

  it("answers unknown tools and bad arguments with errors the model can fix", async () => {
    const { session, provider } = setup();
    provider.queue({ calls: [{ name: "teleport", args: {} }, { name: "read", args: { offset: 3 } }] }, { text: "sorry" });
    await session.prompt("go");
    const [unknown, invalid] = results(session.events());
    expect(unknown?.type === "tool.result" && unknown.content).toMatch(/no tool called "teleport"/);
    expect(invalid?.type === "tool.result" && invalid.content).toMatch(/missing required field "path"/);
  });

  it("coerces numbers sent as strings", async () => {
    const { cwd, session, provider } = setup();
    writeFileSync(join(cwd, "n.txt"), "1\n2\n3\n4\n");
    provider.queue({ calls: [{ name: "read", args: { path: "n.txt", offset: "3" } }] }, { text: "ok" });
    await session.prompt("go");
    const r = results(session.events())[0];
    expect(r?.type === "tool.result" && r.content.startsWith("3\t3")).toBe(true);
  });

  it("sends AGENTS.md with the first message and never in the system prompt", async () => {
    const cwd = tempDir();
    writeFileSync(join(cwd, "AGENTS.md"), "Always use tabs.");
    const { session, provider } = setup({ cwd, instructions: undefined });
    provider.queue({ text: "noted" });
    await session.prompt("hello");
    const request = provider.requests[0]!;
    expect(request.system).toBe(SYSTEM_PROMPT);
    const first = request.messages[0];
    expect(first?.role === "user" && first.text).toMatch(/<project-instructions>[\s\S]*Always use tabs\.[\s\S]*hello$/);
  });

  it("restores the mode and the todo list on resume", async () => {
    const { session, provider, opts } = setup();
    session.setMode("auto-edit");
    provider.queue(
      { calls: [{ name: "todo", args: { todos: [{ content: "step one", status: "in_progress" }] } }] },
      { text: "planned" },
    );
    await session.prompt("plan it");
    expect(session.todos).toEqual([{ content: "step one", status: "in_progress" }]);
    session.close();

    const { mode: _ignored, ...rest } = opts;
    const resumed = Session.resume(session.id, rest);
    expect(resumed.mode).toBe("auto-edit");
    expect(resumed.todos).toEqual([{ content: "step one", status: "in_progress" }]);
  });

  it("redacts secrets in tool output before logging or sending them", async () => {
    const secret = "sk-test-0123456789abcdefghijklmnop";
    const { cwd, session, provider } = setup({ redactor: new Redactor({ MY_SERVICE_API_KEY: secret }) });
    writeFileSync(join(cwd, ".env"), `KEY=${secret}\n`);
    provider.queue({ calls: [{ name: "read", args: { path: ".env" } }] }, { text: "ok" });
    await session.prompt("show me");
    const logged = JSON.stringify(session.events());
    expect(logged).not.toContain(secret);
    expect(logged).toContain("[redacted]");
  });

  it("sends a user's ! command with the next message", async () => {
    const { session, provider } = setup();
    await session.runShell("echo hello-from-shell");
    expect(session.events().filter((e) => e.type !== "turn.ended").at(-1)).toMatchObject({ type: "user.shell", command: "echo hello-from-shell", exitCode: 0 });
    provider.queue({ text: "saw it" });
    await session.prompt("did you see that?");
    const first = provider.requests[0]!.messages[0];
    expect(first?.role === "user" && first.text).toMatch(/hello-from-shell[\s\S]*did you see that\?$/);
  });

  it("answers a call with invalid JSON arguments with an error naming the problem", async () => {
    const { session, provider } = setup();
    provider.queue({ calls: [{ name: "read", args: {} }] }, { text: "retrying" });
    // The scripted provider cannot produce bad JSON, so mark the call the way pi-ai would.
    const original = provider.stream.bind(provider);
    provider.stream = async function* (request) {
      for await (const event of original(request)) {
        if (event.type === "toolcall") yield { type: "toolcall", call: { ...event.call, argsError: "Unexpected end of JSON input" } };
        else if (event.type === "done") {
          const parts = event.result.parts.map((p) => (p.type === "toolCall" ? { ...p, argsError: "Unexpected end of JSON input" } : p));
          yield { type: "done", result: { ...event.result, parts } };
        } else yield event;
      }
    };
    await session.prompt("go");
    const r = results(session.events())[0];
    expect(r?.type === "tool.result" && r.content).toMatch(/not valid JSON \(Unexpected end of JSON input\)/);
  });

  it("logs why each turn ended", async () => {
    const { session, provider } = setup();
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.abort();
    });
    provider.queue({ calls: [{ name: "bash", args: { command: "touch q" } }] });
    await session.prompt("one");
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "interrupted" });
  });

  it("streams a ! command's output and stops it on abort", async () => {
    const { session, seen } = setup();
    const t0 = Date.now();
    const run = session.runShell("echo first-line; sleep 5; echo never");
    await new Promise((r) => setTimeout(r, 300));
    expect(session.shellRunning).toBe(true);
    session.abort();
    await run;
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(session.shellRunning).toBe(false);
    expect(seen.some((e) => e.type === "shell.started")).toBe(true);
    const progress = seen.filter((e) => e.type === "shell.progress").map((e) => (e.type === "shell.progress" ? e.text : "")).join("");
    expect(progress).toContain("first-line");
    const logged = session.events().at(-1);
    expect(logged?.type === "user.shell" && logged.output).not.toContain("never");
  });

  it("lets the model edit a file the user attached whole without reading it first", async () => {
    const { cwd, session, provider } = setup({ mode: "auto-edit" });
    writeFileSync(join(cwd, "a.txt"), "old\n");
    session.markRead([join(cwd, "a.txt")]);
    provider.queue({ calls: [{ name: "edit", args: { path: "a.txt", old_string: "old", new_string: "new" } }] }, { text: "done" });
    await session.prompt("change it");
    const r = results(session.events())[0];
    expect(r).toMatchObject({ isError: false });
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("new\n");

    // Attached through a link: it is the same file.
    symlinkSync(cwd, `${cwd}-link`);
    writeFileSync(join(cwd, "b.txt"), "old\n");
    session.markRead([join(`${cwd}-link`, "b.txt")]);
    provider.queue({ calls: [{ name: "edit", args: { path: "b.txt", old_string: "old", new_string: "new" } }] }, { text: "done" });
    await session.prompt("change that too");
    expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("new\n");
  });

  it("keeps the system prompt and tool schemas under the token budget", () => {
    const schemas = JSON.stringify(toolSchemas(builtinTools()));
    // About four characters per token for English and JSON; 3,000 tokens is roughly 12,000 characters.
    const approxTokens = Math.ceil((SYSTEM_PROMPT.length + schemas.length) / 4);
    expect(approxTokens).toBeLessThan(3000);
  });
});
