import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  EventLog,
  type ModelInfo,
  type ModelProvider,
  type Part,
  Session,
  type SessionOptions,
  type StopReason,
  type StreamEvent,
  type StreamRequest,
} from "@fry/core";
import { PiProvider } from "@fry/providers";
import { afterEach, describe, expect, it } from "vitest";
import { createFryAcpAgent, mcpServersFromAcp, promptText, runAcpServer, toolKind } from "../src/acp-server.js";
import { createFryMcpServer, runMcpServer } from "../src/mcp-server.js";
import { protectStdout, topLevel, type WorkerHost } from "../src/worker.js";

// ── a scripted model ────────────────────────────────────────────

const TEST_MODEL: ModelInfo = { provider: "test", id: "scripted", name: "Scripted", contextWindow: 100_000, maxOutput: 8_000, reasoning: true };

interface Script {
  thinking?: string;
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  /** Delay between chunks, ms. */
  delayMs?: number;
  stop?: StopReason;
  error?: string;
}

class ScriptedProvider implements ModelProvider {
  readonly requests: StreamRequest[] = [];
  private scripts: Script[] = [];
  private seq = 0;

  queue(...scripts: Script[]): this {
    this.scripts.push(...scripts);
    return this;
  }
  listModels(): ModelInfo[] {
    return [TEST_MODEL];
  }
  resolveModel(ref: string): ModelInfo | undefined {
    return ref === "test/scripted" || ref === "scripted" ? TEST_MODEL : undefined;
  }
  async isConfigured(): Promise<boolean> {
    return true;
  }
  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...request, signal: undefined }));
    const script = this.scripts.shift() ?? { text: "(no script)" };
    const parts: Part[] = [];
    const usage = { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001 };
    for (const [kind, body] of [["thinking", script.thinking ?? ""], ["text", script.text ?? ""]] as const) {
      if (!body) continue;
      const part = { type: kind, text: "" };
      parts.push(part);
      for (const chunk of body.match(/.{1,4}/gs) ?? []) {
        await new Promise((r) => setTimeout(r, script.delayMs ?? 0));
        if (request.signal?.aborted) {
          yield { type: "done", result: { parts, usage, stopReason: "aborted" } };
          return;
        }
        part.text += chunk;
        yield { type: kind, delta: chunk };
      }
    }
    for (const call of script.calls ?? []) {
      const id = `call_${++this.seq}`;
      yield { type: "toolcall.start", id, name: call.name };
      const part = { type: "toolCall" as const, id, name: call.name, args: call.args };
      parts.push(part);
      yield { type: "toolcall", call: part };
    }
    const stopReason: StopReason = script.stop ?? (script.error ? "error" : (script.calls?.length ?? 0) > 0 ? "toolUse" : "stop");
    yield { type: "done", result: { parts, usage, stopReason, ...(script.error ? { error: script.error } : {}) } };
  }
}

// ── a host around it ────────────────────────────────────────────

function setup(provider: ModelProvider = new ScriptedProvider(), model: ModelInfo = TEST_MODEL) {
  const cwd = mkdtempSync(join(tmpdir(), "fry-worker-"));
  const log = new EventLog(":memory:");
  const opened: Session[] = [];
  const base = (dir: string): Omit<SessionOptions, "model"> => ({
    log,
    provider,
    cwd: dir,
    version: "test",
    snapshot: () => ({ cwd: dir }),
    instructions: false,
    jobPollMs: 0,
    spillRoot: join(dir, ".spill"),
  });
  const host: WorkerHost = {
    version: "9.9.9",
    defaultCwd: cwd,
    async open(req) {
      const m = req.model ? provider.resolveModel(req.model) : model;
      if (!m) throw new Error(`Unknown model "${req.model}"`);
      const options: SessionOptions = { ...base(req.cwd), model: m, ...(req.mode ? { mode: req.mode } : {}) };
      const session = req.resumeId ? Session.resume(req.resumeId, options) : Session.create(options);
      opened.push(session);
      return {
        session,
        cwd: req.cwd,
        extensions: { commands: [], skills: [], report: () => "" },
        workflow: { base: base(req.cwd), cwd: req.cwd, configDir: req.cwd, trusted: true, agents: [] },
        dispose: async () => session.close(),
      };
    },
    findSession: (id) => log.findSession(id),
    listSessions: (dir, limit = 20) => topLevel(log, dir, limit),
    async workflow(dir) {
      return { context: { base: base(dir), cwd: dir, configDir: dir, trusted: true, agents: [] }, model, dispose: async () => {} };
    },
  };
  return { host, log, cwd, opened, provider };
}

type PermissionAnswer = (req: acp.RequestPermissionRequest, signal: AbortSignal) => Promise<acp.RequestPermissionResponse> | acp.RequestPermissionResponse;

const pick = (optionId: string): PermissionAnswer => () => ({ outcome: { outcome: "selected", optionId } });

const connections: { close(): void }[] = [];
afterEach(() => {
  for (const c of connections.splice(0)) c.close();
});

async function connect(host: WorkerHost, answer: PermissionAnswer = pick("allow-once")) {
  const updates: acp.SessionNotification[] = [];
  const permissions: acp.RequestPermissionRequest[] = [];
  const client = acp
    .client({ name: "test-client" })
    .onNotification("session/update", ({ params }) => {
      updates.push(params);
    })
    .onRequest("session/request_permission", async ({ params, signal }) => {
      permissions.push(params);
      return answer(params, signal);
    });
  const connection = client.connect(createFryAcpAgent(host));
  connections.push(connection);
  const agent = connection.agent;
  const init = await agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } } });
  return { agent, updates, permissions, init, connection };
}

const kinds = (updates: acp.SessionNotification[]) => updates.map((u) => u.update.sessionUpdate);
const text = (updates: acp.SessionNotification[], kind: string) =>
  updates
    .map((u) => u.update)
    .filter((u) => u.sessionUpdate === kind)
    .map((u) => ("content" in u && u.content && !Array.isArray(u.content) && u.content.type === "text" ? u.content.text : ""))
    .join("");
const toolUpdates = (updates: acp.SessionNotification[]) =>
  updates.map((u) => u.update).filter((u): u is Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }> => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update");

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ── fry acp ─────────────────────────────────────────────────────

describe("fry acp", () => {
  it("initializes with Fry's capabilities", async () => {
    const { init } = await connect(setup().host);
    expect(init.protocolVersion).toBe(acp.PROTOCOL_VERSION);
    expect(init.agentInfo).toMatchObject({ name: "fry", version: "9.9.9" });
    expect(init.agentCapabilities).toMatchObject({ loadSession: true, promptCapabilities: { image: false, embeddedContext: true } });
  });

  it("creates a session in the client's folder with Fry's permission modes", async () => {
    const { host, cwd, opened } = setup();
    const { agent } = await connect(host);
    const res = await agent.request("session/new", { cwd, mcpServers: [] });
    expect(res.sessionId).toBe(opened[0]!.id);
    expect(res.modes?.currentModeId).toBe("ask");
    expect(res.modes?.availableModes.map((m) => m.id)).toEqual(["ask", "auto-edit", "auto", "full", "plan"]);
    await expect(agent.request("session/new", { cwd: "relative/path", mcpServers: [] })).rejects.toThrow(/absolute/);
  });

  it("streams text and thinking, and ends the turn", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ thinking: "Let me think.", text: "Hello from the scripted model." });
    const { agent, updates } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    const res = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(text(updates, "agent_thought_chunk")).toBe("Let me think.");
    expect(text(updates, "agent_message_chunk")).toBe("Hello from the scripted model.");
    expect(updates.every((u) => u.sessionId === sessionId)).toBe(true);
    expect((provider as ScriptedProvider).requests[0]!.messages.at(-1)).toMatchObject({ role: "user" });
  });

  it("runs on the offline demo model", async () => {
    const provider = new PiProvider({ version: "test", demoTokensPerSecond: 100_000 });
    const { host, cwd } = setup(provider, provider.resolveModel("demo")!);
    const { agent, updates } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    const res = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hello there" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(text(updates, "agent_message_chunk")).toMatch(/demo model/i);
  });

  it("asks the client before a write and shows the change as a diff when allowed", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "Writing.", calls: [{ name: "write", args: { path: "notes.txt", content: "one\ntwo\n" } }] }, { text: "Done." });
    const { agent, updates, permissions } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    const res = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "write notes" }] });
    expect(res.stopReason).toBe("end_turn");
    expect(readFileSync(join(cwd, "notes.txt"), "utf8")).toBe("one\ntwo\n");

    expect(permissions).toHaveLength(1);
    const ask = permissions[0]!;
    expect(ask.options.map((o) => o.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(ask.toolCall).toMatchObject({ title: "Write notes.txt", kind: "edit", locations: [{ path: join(cwd, "notes.txt") }] });
    expect(ask.toolCall.content?.[0]).toMatchObject({ type: "diff", path: join(cwd, "notes.txt"), oldText: null, newText: "one\ntwo\n" });

    const calls = toolUpdates(updates);
    expect(calls[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "edit", status: "pending", title: "Write notes.txt", rawInput: { path: "notes.txt" } });
    const last = calls.at(-1)!;
    expect(last).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed" });
    expect(last.content?.[0]).toMatchObject({ type: "diff", path: join(cwd, "notes.txt"), oldText: null, newText: "one\ntwo\n" });
    // The permission prompt came after the client had seen the tool call.
    expect(kinds(updates).indexOf("tool_call")).toBeGreaterThanOrEqual(0);
  });

  it("refuses the call when the client rejects, and the model is told", async () => {
    const { host, cwd, provider } = setup();
    const scripted = provider as ScriptedProvider;
    scripted.queue({ calls: [{ name: "write", args: { path: "nope.txt", content: "x" } }] }, { text: "Understood." });
    const { agent, updates } = await connect(host, pick("deny"));
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    expect((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "write" }] })).stopReason).toBe("end_turn");
    expect(existsSync(join(cwd, "nope.txt"))).toBe(false);
    expect(toolUpdates(updates).at(-1)).toMatchObject({ status: "failed" });
    expect(JSON.stringify(scripted.requests[1]!.messages)).toContain("declined");
  });

  it("'always allow' adds a rule for the rest of the session", async () => {
    const { host, cwd, provider, opened } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "bash", args: { command: "touch one.txt" } }] }, { text: "ok" }, { calls: [{ name: "bash", args: { command: "touch two.txt" } }] }, { text: "ok" });
    const { agent, permissions } = await connect(host, pick("allow-session"));
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "one" }] });
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "two" }] });
    expect(permissions).toHaveLength(1);
    expect(opened[0]!.allowedThisSession).toEqual(["bash(touch*)"]);
    expect(existsSync(join(cwd, "one.txt")) && existsSync(join(cwd, "two.txt"))).toBe(true);
  });

  it("shows an edit as a diff of the whole file, with the kind and location", async () => {
    const { host, cwd, provider } = setup();
    writeFileSync(join(cwd, "a.ts"), "const a = 1;\nconst b = 2;\n");
    (provider as ScriptedProvider).queue(
      { calls: [{ name: "read", args: { path: "a.ts" } }] },
      { calls: [{ name: "edit", args: { path: "a.ts", old_string: "const b = 2;", new_string: "const b = 3;" } }] },
      { text: "Edited." },
    );
    const { agent, updates, permissions } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "edit" }] });
    expect(permissions[0]!.toolCall.content?.[0]).toMatchObject({ type: "diff", oldText: "const a = 1;\nconst b = 2;\n", newText: "const a = 1;\nconst b = 3;\n" });
    const calls = toolUpdates(updates);
    expect(calls.find((c) => c.sessionUpdate === "tool_call" && c.title === "Read a.ts")).toMatchObject({ kind: "read", locations: [{ path: join(cwd, "a.ts") }] });
    const done = calls.filter((c) => c.status === "completed");
    expect(done[0]!.content?.[0]).toMatchObject({ type: "content" });
    expect(done[1]!.content?.[0]).toEqual({ type: "diff", path: join(cwd, "a.ts"), oldText: "const a = 1;\nconst b = 2;\n", newText: "const a = 1;\nconst b = 3;\n" });
  });

  it("sends the todo list as a plan", async () => {
    const { host, cwd, provider } = setup();
    const todos = [
      { content: "Read the code", status: "completed" },
      { content: "Fix the bug", status: "in_progress" },
      { content: "Run the tests", status: "pending" },
    ];
    (provider as ScriptedProvider).queue({ calls: [{ name: "todo", args: { todos } }] }, { text: "Planned." });
    const { agent, updates } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "plan" }] });
    const plan = updates.map((u) => u.update).find((u) => u.sessionUpdate === "plan");
    expect(plan).toEqual({ sessionUpdate: "plan", entries: todos.map((t) => ({ ...t, priority: "medium" })) });
    expect(toolUpdates(updates)[0]).toMatchObject({ kind: "think", title: "Update the plan" });
  });

  it("cancels a streaming turn", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "a long reply that keeps going and going and going and going", delayMs: 15 });
    const { agent, updates } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    const pending = agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "talk" }] });
    await until(() => updates.some((u) => u.update.sessionUpdate === "agent_message_chunk"));
    await agent.notify("session/cancel", { sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(text(updates, "agent_message_chunk").length).toBeLessThan(40);
  });

  it("cancels while a permission prompt is open", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "write", args: { path: "x.txt", content: "x" } }] });
    const { agent, updates, permissions } = await connect(host, (_req, signal) => new Promise((done) => signal.addEventListener("abort", () => done({ outcome: { outcome: "cancelled" } }))));
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    const pending = agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "write" }] });
    await until(() => permissions.length === 1);
    await agent.notify("session/cancel", { sessionId });
    expect((await pending).stopReason).toBe("cancelled");
    expect(existsSync(join(cwd, "x.txt"))).toBe(false);
    expect(toolUpdates(updates).at(-1)).toMatchObject({ status: "failed" });
  });

  it("maps set_mode to Fry's permission modes", async () => {
    const { host, cwd, provider, opened } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "write", args: { path: "p.txt", content: "x" } }] }, { text: "Plan mode, so I described it." });
    const { agent, updates, permissions } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/set_mode", { sessionId, modeId: "plan" });
    expect(opened[0]!.mode).toBe("plan");
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "write" }] });
    expect(permissions).toHaveLength(0);
    expect(existsSync(join(cwd, "p.txt"))).toBe(false);
    expect(toolUpdates(updates).at(-1)).toMatchObject({ status: "failed" });
    // The client's own change is not echoed back; Fry's are.
    expect(kinds(updates)).not.toContain("current_mode_update");
    opened[0]!.setMode("auto-edit");
    await until(() => kinds(updates).includes("current_mode_update"));
    expect(updates.map((u) => u.update).find((u) => u.sessionUpdate === "current_mode_update")).toMatchObject({ currentModeId: "auto-edit" });
    await expect(agent.request("session/set_mode", { sessionId, modeId: "yolo" })).rejects.toThrow(/Unknown mode/);
  });

  it("reports max_tokens, and fails the prompt on a model error", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "cut off", stop: "length" }, { error: "overloaded" });
    const { agent } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    expect((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "a" }] })).stopReason).toBe("max_tokens");
    await expect(agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "b" }] })).rejects.toThrow(/overloaded/);
  });

  it("loads a session and replays it as updates", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue(
      { thinking: "Hmm.", text: "Writing it.", calls: [{ name: "write", args: { path: "r.txt", content: "hello\n" } }] },
      { calls: [{ name: "todo", args: { todos: [{ content: "Write r.txt", status: "completed" }] } }] },
      { text: "All done." },
    );
    const first = await connect(host);
    const { sessionId } = await first.agent.request("session/new", { cwd, mcpServers: [] });
    await first.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "make r.txt" }] });
    await first.agent.request("session/set_mode", { sessionId, modeId: "auto-edit" });
    first.connection.close();

    const second = await connect(host);
    const res = await second.agent.request("session/load", { sessionId, cwd, mcpServers: [] });
    expect(res?.modes?.currentModeId).toBe("auto-edit");
    expect(text(second.updates, "user_message_chunk")).toBe("make r.txt");
    expect(text(second.updates, "agent_thought_chunk")).toBe("Hmm.");
    expect(text(second.updates, "agent_message_chunk")).toBe("Writing it.All done.");
    const calls = toolUpdates(second.updates);
    expect(calls[0]).toMatchObject({ sessionUpdate: "tool_call", kind: "edit", title: "Write r.txt" });
    expect(calls[1]).toMatchObject({ sessionUpdate: "tool_call_update", status: "completed" });
    expect(calls[1]!.content?.[0]).toMatchObject({ type: "diff", path: join(cwd, "r.txt"), oldText: null, newText: "hello" });
    expect(kinds(second.updates)).toContain("plan");

    // And the loaded session carries on.
    (provider as ScriptedProvider).queue({ text: "Still here." });
    await second.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "again" }] });
    expect(text(second.updates, "agent_message_chunk")).toContain("Still here.");
    await expect(second.agent.request("session/load", { sessionId: "nope", cwd, mcpServers: [] })).rejects.toThrow();
  });

  it("lists sessions", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "ok" });
    const { agent } = await connect(host);
    const { sessionId } = await agent.request("session/new", { cwd, mcpServers: [] });
    await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "titled" }] });
    const list = await agent.request("session/list", { cwd });
    expect(list.sessions[0]).toMatchObject({ sessionId, cwd, title: "titled" });
  });

  it("speaks newline-delimited JSON on the streams it is given", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "over stdio" });
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const served = runAcpServer(host, { stdin: toAgent, stdout: fromAgent });
    const chunks: string[] = [];
    const client = acp.client({ name: "stdio-client" }).onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") chunks.push(params.update.content.text);
    });
    const raw: string[] = [];
    fromAgent.on("data", (b: Buffer) => raw.push(b.toString()));
    const connection = client.connect(acp.ndJsonStream(Writable.toWeb(toAgent) as WritableStream<Uint8Array>, Readable.toWeb(fromAgent) as ReadableStream<Uint8Array>));
    await connection.agent.request("initialize", { protocolVersion: acp.PROTOCOL_VERSION });
    const { sessionId } = await connection.agent.request("session/new", { cwd, mcpServers: [] });
    await connection.agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(chunks.join("")).toBe("over stdio");
    for (const line of raw.join("").split("\n").filter(Boolean)) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
    toAgent.end();
    connection.close();
    expect(await served).toBe(0);
  });

  it("turns prompt blocks into one message, embedded files as attachments", () => {
    const cwd = "/work/app";
    const message = promptText(
      [
        { type: "text", text: "Fix " },
        { type: "resource_link", name: "a.ts", uri: "file:///work/app/src/a.ts" },
        { type: "text", text: " please." },
        { type: "resource", resource: { uri: "file:///work/app/src/b.ts", text: "export const b = 1;\n" } },
        { type: "image", data: "", mimeType: "image/png" },
      ],
      cwd,
    );
    expect(message).toBe('Fix @src/a.ts please.[image omitted: Fry takes text only over ACP]\n\n<file path="src/b.ts">\nexport const b = 1;\n</file>');
  });

  it("maps client MCP servers and tool kinds", () => {
    expect(
      mcpServersFromAcp([
        { name: "local", command: "srv", args: ["--x"], env: [{ name: "K", value: "v" }] },
        { type: "http", name: "remote", url: "https://example.test/mcp", headers: [{ name: "Authorization", value: "t" }] },
      ]),
    ).toEqual({
      local: { command: "srv", args: ["--x"], env: { K: "v" } },
      remote: { type: "http", url: "https://example.test/mcp", headers: { Authorization: "t" } },
    });
    expect(mcpServersFromAcp([])).toBeUndefined();
    expect(["read", "edit", "write", "bash", "grep", "glob", "web_fetch", "todo", "task"].map(toolKind)).toEqual(["read", "edit", "edit", "execute", "search", "search", "fetch", "think", "other"]);
  });

  it("keeps stdout for the protocol: other writes go to stderr", () => {
    const seen: string[] = [];
    const stderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      seen.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const guard = protectStdout();
    try {
      // console.log goes through process.stdout.write too (vitest replaces console, so it is not checked here).
      process.stdout.write("stray log line\n");
    } finally {
      guard.restore();
      process.stderr.write = stderrWrite;
    }
    expect(seen.join("")).toContain("stray log line");
  });
});

// ── fry mcp ─────────────────────────────────────────────────────

async function mcpClient(host: WorkerHost, mode?: "plan" | "ask" | "auto-edit" | "full") {
  const server = createFryMcpServer(host, mode ? { mode } : {});
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(clientSide);
  connections.push({ close: () => void client.close() });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as { type: string; text: string }[];
    return { text: content.map((c) => c.text).join(""), structured: res.structuredContent as Record<string, unknown>, isError: res.isError === true };
  };
  return { client, call };
}

describe("fry mcp", () => {
  it("offers fry_run, fry_sessions and fry_workflow", async () => {
    const { client } = await mcpClient(setup().host);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["fry_run", "fry_sessions", "fry_workflow"]);
    expect(tools[0]!.inputSchema.required).toEqual(["prompt"]);
  });

  it("fry_run runs a session to the end in plan mode and returns the reply", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "read", args: { path: "a.txt" } }] }, { text: "The file says hi." });
    writeFileSync(join(cwd, "a.txt"), "hi\n");
    const { call } = await mcpClient(host);
    const res = await call("fry_run", { prompt: "what is in a.txt?" });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/^The file says hi\.\n\n---\n/);
    expect(res.text).toContain("plan mode");
    expect(res.text).toContain("Files changed: none");
    expect(res.structured).toMatchObject({ reply: "The file says hi.", mode: "plan", filesChanged: [], denied: [], cost: 0.002 });
  });

  it("fry_run refuses writes in plan mode and says so", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "write", args: { path: "w.txt", content: "x" } }] }, { text: "I could not write it." });
    const { call } = await mcpClient(host, "full");
    const res = await call("fry_run", { prompt: "write w.txt" });
    expect(existsSync(join(cwd, "w.txt"))).toBe(false);
    expect(res.text).toContain("Refused (no one can approve over MCP): Write w.txt (not allowed in plan mode)");
    expect(res.structured.denied).toEqual(["Write w.txt (not allowed in plan mode)"]);
  });

  it("fry_run never prompts: a call needing approval is denied", async () => {
    const { host, cwd, provider } = setup();
    const scripted = provider as ScriptedProvider;
    scripted.queue({ calls: [{ name: "write", args: { path: "w.txt", content: "x" } }] }, { text: "Needs approval." });
    const { call } = await mcpClient(host, "full");
    const res = await call("fry_run", { prompt: "write w.txt", mode: "ask" });
    expect(existsSync(join(cwd, "w.txt"))).toBe(false);
    expect(res.structured.denied).toEqual(["Write w.txt (needs approval)"]);
    expect(JSON.stringify(scripted.requests[1]!.messages)).toContain("nobody can approve");
  });

  it("fry_run cannot go wider than the server's mode", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ calls: [{ name: "write", args: { path: "w.txt", content: "x" } }] }, { text: "ok" });
    const { call } = await mcpClient(host, "auto-edit");
    const res = await call("fry_run", { prompt: "write", mode: "full" });
    expect(res.structured.mode).toBe("auto-edit");
    expect(res.text).toContain("this server allows at most auto-edit");
    expect(readFileSync(join(cwd, "w.txt"), "utf8")).toBe("x");
    expect(res.structured.filesChanged).toEqual(["w.txt"]);
    expect(res.text).toContain("Files changed: w.txt");
  });

  it("fry_run rejects a bad mode or model", async () => {
    const { call } = await mcpClient(setup().host, "full");
    expect(await call("fry_run", { prompt: "x", mode: "yolo" })).toMatchObject({ isError: true });
    expect((await call("fry_run", { prompt: "x", model: "nope" })).text).toContain('Unknown model "nope"');
    expect(await call("fry_run", { prompt: " " })).toMatchObject({ isError: true });
  });

  it("fry_sessions lists recent sessions", async () => {
    const { host, cwd, provider } = setup();
    (provider as ScriptedProvider).queue({ text: "ok" });
    const { call } = await mcpClient(host);
    const run = await call("fry_run", { prompt: "first task" });
    const res = await call("fry_sessions", {});
    expect(res.text).toContain("first task");
    expect((res.structured.sessions as { id: string; cwd: string }[])[0]).toMatchObject({ id: run.structured.sessionId, cwd });
    expect((await call("fry_sessions", { cwd: "/somewhere/else" })).text).toContain("No Fry sessions");
  });

  it("serves JSON-RPC lines on the streams it is given and stops when stdin ends", async () => {
    const { host } = setup();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    let buffer = "";
    stdout.on("data", (b: Buffer) => {
      buffer += b.toString();
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        lines.push(JSON.parse(buffer.slice(0, i)) as Record<string, unknown>);
        buffer = buffer.slice(i + 1);
      }
    });
    const served = runMcpServer(host, { mode: "plan", stdin, stdout });
    const send = (msg: object) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } } });
    await until(() => lines.length === 1);
    expect(lines[0]).toMatchObject({ id: 1, result: { serverInfo: { name: "fry" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    await until(() => lines.length === 2);
    expect((lines[1]!.result as { tools: { name: string }[] }).tools.map((t) => t.name)).toContain("fry_run");
    stdin.end();
    expect(await served).toBe(0);
  });

  it("fry_workflow refuses approval gates unless the server runs in full mode", async () => {
    const { host, cwd, provider } = setup();
    const file = join(cwd, "ship.yaml");
    writeFileSync(file, 'name: ship\nsteps:\n  - id: ok\n    gate: { approval: "Ship it?" }\n  - id: say\n    prompt: "Say shipped."\n');
    const plan = await mcpClient(host);
    const refused = await plan.call("fry_workflow", { name: file });
    expect(refused.isError).toBe(true);
    expect(refused.structured.refused).toEqual(['approval gate "Ship it?" (needs `fry mcp --mode full`)']);

    (provider as ScriptedProvider).queue({ text: "Shipped." });
    const full = await mcpClient(host, "full");
    const done = await full.call("fry_workflow", { name: file });
    expect(done.structured).toMatchObject({ status: "done", refused: [] });
    expect(done.text).toContain("Workflow ship done");
  });
});
