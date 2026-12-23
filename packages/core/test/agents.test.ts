import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AgentBackendHost,
  type AgentCallbacks,
  type AgentPermissionRequest,
  type AgentSpec,
  type AgentTransport,
  type AgentUpdate,
  type AnyTool,
  agentModel,
  claudeToolArgs,
  fryToolName,
  startToolServer,
  agentParts,
  checkPermission,
  claudeCodeArgs,
  chooseOption,
  createAcpHost,
  discoverAgents,
  EventLog,
  findOnPath,
  fryKindOf,
  projectConversation,
  refreshRegistry,
  REGISTRY_FILE,
  Session,
  type SessionEvent,
  type SessionOptions,
  splitFileBlocks,
  Redactor,
} from "../src/index.js";
import { askUserTool } from "../src/tools/ask-user.js";
import { builtinTools, toolSchemas } from "../src/tools/registry.js";
import { ScriptedProvider } from "./helpers.js";
// @ts-expect-error: a plain .mjs fixture without type declarations
import { fixtureAgent } from "./fixtures/acp-agent.mjs";

const FIXTURE = fileURLToPath(new URL("./fixtures/acp-agent.mjs", import.meta.url));

interface Step {
  [key: string]: unknown;
}
interface FixtureScript {
  auth?: boolean;
  loadSession?: boolean;
  embeddedContext?: boolean;
  turns: { steps: Step[]; stopReason?: string }[];
}

function tmp(prefix = "fry-agents-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const FIXTURE_SPEC: AgentSpec = { id: "fixture", name: "Fixture Agent", command: "fixture", args: [], source: "config", status: "ready" };

/** A host whose agents run in-process on the SDK's in-memory connection. */
function memoryHost(script: FixtureScript, closed: { count: number } = { count: 0 }): AgentBackendHost {
  return createAcpHost({
    agents: () => [FIXTURE_SPEC],
    cancelGraceMs: 500,
    transport: (): AgentTransport => ({
      target: fixtureAgent(script),
      stderrTail: () => "",
      exited: new Promise(() => {}),
      kill: async () => {
        closed.count++;
      },
    }),
  });
}

/** A host that spawns the fixture as a real process, as a config agent would be. */
function spawnHost(script: FixtureScript, dir = tmp()): { host: AgentBackendHost; spec: AgentSpec; scriptPath: string } {
  const scriptPath = join(dir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(script));
  const agents = () => discoverAgents({ config: { fixture: { command: process.execPath, args: [FIXTURE], env: { FRY_ACP_SCRIPT: scriptPath }, name: "Fixture Agent" } }, env: { PATH: "" } });
  const host = createAcpHost({ agents, cancelGraceMs: 500 });
  return { host, spec: host.get("fixture")!, scriptPath };
}

function recorder(overrides: Partial<AgentCallbacks> = {}) {
  const updates: AgentUpdate[] = [];
  const permissions: AgentPermissionRequest[] = [];
  const callbacks: AgentCallbacks = {
    update: (u) => updates.push(u),
    requestPermission: async (r) => {
      permissions.push(r);
      return "allow-once";
    },
    readTextFile: async () => "file text",
    writeTextFile: async () => {},
    ...overrides,
  };
  return { updates, permissions, callbacks };
}

function text(updates: AgentUpdate[]): string {
  return updates.flatMap((u) => (u.type === "text" ? [u.delta] : [])).join("");
}

// ── discovery ────────────────────────────────────────────────────

describe("agent discovery", () => {
  function fakeBin(dir: string, name: string, executable = true) {
    const p = join(dir, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, executable ? 0o755 : 0o644);
  }

  it("merges known agents, the cached registry and config, and probes PATH", () => {
    const bin = tmp();
    fakeBin(bin, "opencode");
    fakeBin(bin, "my-agent");
    fakeBin(bin, "some-agent");
    fakeBin(bin, "codex-acp", false);
    const data = tmp();
    writeFileSync(
      join(data, REGISTRY_FILE),
      JSON.stringify({
        version: "1",
        agents: [
          { id: "opencode", name: "OpenCode", description: "The opencode agent", license: "MIT", distribution: { binary: { "linux-x86_64": { archive: "https://x/oc.tgz", cmd: "./opencode" } } } },
          { id: "claude-acp", name: "Claude", description: "Claude over ACP", license: "Apache-2.0", distribution: { npx: { package: "@agentclientprotocol/claude-agent-acp@1.0.0" } } },
          { id: "some-agent", name: "Some Agent", distribution: { npx: { package: "@x/some-agent", args: ["--acp"] } } },
          { id: "uv-agent", name: "UV Agent", distribution: { uvx: { package: "uv-agent" } } },
          { id: "mac-only", name: "Mac Only", distribution: { binary: { "darwin-aarch64": { archive: "https://x/m.tgz", cmd: "./mac-only" } } } },
          { id: "../evil", name: "Bad id" },
        ],
      }),
    );
    const agents = discoverAgents({
      dataDir: data,
      env: { PATH: bin },
      platform: "linux",
      arch: "x64",
      config: { mine: { command: "my-agent", args: ["--acp"] }, gemini: { command: "gemini-dev", args: ["--experimental-acp"] } },
    });
    const by = (id: string) => agents.find((a) => a.id === id);

    expect(by("opencode")).toMatchObject({ status: "ready", command: "opencode", args: ["acp"], source: "known", description: "The opencode agent", license: "MIT", name: "opencode" });
    expect(by("claude")).toMatchObject({ status: "installable", command: "claude-agent-acp", installHint: expect.stringContaining("@anthropic-ai/claude-code"), license: "Apache-2.0" });
    // Not executable means not ready.
    expect(by("codex")).toMatchObject({ status: "installable" });
    expect(by("some-agent")).toMatchObject({ status: "ready", command: "some-agent", args: ["--acp"], source: "registry", installHint: "npm i -g @x/some-agent" });
    expect(by("uv-agent")).toMatchObject({ status: "installable", installHint: "uv tool install uv-agent" });
    expect(by("mac-only")).toMatchObject({ status: "unavailable" });
    expect(by("../evil")).toBeUndefined();
    expect(by("mine")).toMatchObject({ status: "ready", command: "my-agent", args: ["--acp"], source: "config" });
    // Config overrides a known agent's command but keeps its name.
    expect(by("gemini")).toMatchObject({ status: "installable", command: "gemini-dev", source: "config", name: "Gemini CLI" });
    // Ready agents come first.
    const firstNotReady = agents.findIndex((a) => a.status !== "ready");
    expect(agents.slice(firstNotReady).every((a) => a.status !== "ready")).toBe(true);
    // No npx -y anywhere: hints are commands for the user.
    expect(agents.some((a) => /npx/.test(a.installHint ?? "") || a.command === "npx")).toBe(false);
  });

  it("works without a registry and finds commands only when executable", () => {
    const bin = tmp();
    fakeBin(bin, "hermes");
    fakeBin(bin, "goose", false);
    const agents = discoverAgents({ env: { PATH: bin }, platform: "linux" });
    expect(agents.map((a) => a.id).sort()).toEqual(["claude", "codex", "copilot", "gemini", "goose", "hermes", "opencode", "qwen"]);
    expect(agents[0]).toMatchObject({ id: "hermes", status: "ready", command: "hermes", args: ["acp"] });
    expect(findOnPath("goose", { PATH: bin }, "linux")).toBeUndefined();
    expect(findOnPath(join(bin, "hermes"), { PATH: "" }, "linux")).toBe(join(bin, "hermes"));
  });

  it("refreshes the registry only when asked, through the given fetch", async () => {
    const data = tmp();
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ version: "2", agents: [{ id: "new-agent", name: "New", distribution: { npx: { package: "new-agent" } } }] }));
    }) as unknown as typeof fetch;
    const registry = await refreshRegistry(data, fetchImpl);
    expect(urls).toEqual(["https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json"]);
    expect(registry.agents).toHaveLength(1);
    expect(existsSync(join(data, REGISTRY_FILE))).toBe(true);
    expect(discoverAgents({ dataDir: data, env: { PATH: "" } }).find((a) => a.id === "new-agent")).toMatchObject({ status: "installable", installHint: "npm i -g new-agent" });

    const failing = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    await expect(refreshRegistry(data, failing)).rejects.toThrow(/HTTP 503/);
  });
});

// ── mapping helpers ──────────────────────────────────────────────

describe("agent permission mapping", () => {
  it("maps ACP kinds to Fry kinds", () => {
    expect(["read", "search", "think", "fetch"].map(fryKindOf)).toEqual(["read", "read", "read", "exec"]);
    expect(["edit", "delete", "move"].map(fryKindOf)).toEqual(["write", "write", "write"]);
    expect(["execute", "other", "switch_mode"].map(fryKindOf)).toEqual(["exec", "exec", "exec"]);
  });

  it("picks the agent's own option for a decision", () => {
    const options = [
      { optionId: "a1", name: "Allow", kind: "allow_once" as const },
      { optionId: "a2", name: "Always", kind: "allow_always" as const },
      { optionId: "r1", name: "Reject", kind: "reject_once" as const },
    ];
    expect(chooseOption(options, { allow: true, by: "user" })).toBe("a1");
    expect(chooseOption(options, { allow: true, by: "user", rule: "agent(x:edit)" })).toBe("a2");
    expect(chooseOption(options, { allow: true, by: "rule", rule: "agent(x:edit)" })).toBe("a1");
    expect(chooseOption(options, { allow: false, by: "mode" })).toBe("r1");
    expect(chooseOption(options, { allow: false, by: "user", interrupted: true })).toBeUndefined();
    expect(chooseOption([{ optionId: "only", name: "Always", kind: "allow_always" }], { allow: true, by: "mode" })).toBe("only");
  });

  it("matches agent(<id>:<kind>) rules and keeps the hard floors", () => {
    const input = { tool: "agent", kind: "exec" as const, subject: "claude:execute", paths: [], root: "/repo" };
    expect(checkPermission(input, "ask", { allow: ["agent(claude:execute)"] })).toMatchObject({ decision: "allow", by: "rule" });
    expect(checkPermission(input, "ask", { allow: ["agent(claude:*)"] })).toMatchObject({ decision: "allow" });
    expect(checkPermission(input, "ask", { allow: ["agent(codex:*)"] })).toMatchObject({ decision: "ask" });
    expect(checkPermission(input, "ask", { deny: ["agent"] })).toMatchObject({ decision: "deny", by: "rule" });
    expect(checkPermission(input, "plan", { allow: ["agent(claude:execute)"] })).toMatchObject({ decision: "deny", by: "mode" });
    expect(checkPermission({ ...input, command: "rm -rf /" }, "full", {})).toMatchObject({ decision: "deny", by: "floor" });
    // An agent's "ls" is still its own claim, not a read-only command Fry checked.
    expect(checkPermission({ ...input, subject: "ls" }, "ask", {})).toMatchObject({ decision: "ask" });
  });

  it("splits @file attachments off a message", () => {
    const msg = 'look at this\n\n<file path="src/a.ts">\nconst a = 1;\n</file>\n\n<file path="b &quot;x&quot;.md">\n# B\n</file>';
    expect(splitFileBlocks(msg)).toEqual({ body: "look at this", files: [{ path: "src/a.ts", text: "const a = 1;" }, { path: 'b "x".md', text: "# B" }] });
    expect(splitFileBlocks("plain")).toEqual({ body: "plain", files: [] });
  });
});

// ── the ACP client ───────────────────────────────────────────────

describe("ACP client (in memory)", () => {
  it("maps message, thought, tool, plan and usage updates", async () => {
    const host = memoryHost({
      turns: [
        {
          steps: [
            { thought: "thinking hard" },
            { text: "Editing " },
            { text: "now." },
            { tool: { id: "t1", title: "Edit a.ts", kind: "edit", content: [{ diff: { path: "/repo/a.ts", oldText: "a", newText: "b" } }], locations: [{ path: "/repo/a.ts", line: 3 }] } },
            { toolUpdate: { id: "t1", status: "in_progress" } },
            { toolUpdate: { id: "t1", status: "completed", content: [{ text: "done" }] } },
            { plan: [{ content: "step one", status: "completed" }, { content: "step two", status: "in_progress", priority: "high" }] },
            { usage: { cost: 0.25 } },
          ],
        },
      ],
    });
    const r = recorder();
    const session = await host.open({ agentId: "fixture", cwd: "/repo", callbacks: r.callbacks });
    expect(session.agentSessionId).toMatch(/^fixture-/);
    const result = await session.prompt([{ type: "text", text: "go" }]);
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage?.cost).toBe(0.25);
    expect(r.updates.find((u) => u.type === "thinking")).toEqual({ type: "thinking", delta: "thinking hard" });
    expect(text(r.updates)).toBe("Editing now.");
    const tools = r.updates.filter((u) => u.type === "tool");
    expect(tools).toHaveLength(3);
    expect(tools[0]).toEqual({
      type: "tool",
      callId: "t1",
      title: "Edit a.ts",
      kind: "edit",
      status: "pending",
      locations: [{ path: "/repo/a.ts", line: 3 }],
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }],
    });
    // Updates merge into the call: the title, kind and locations stay; the content is replaced.
    expect(tools[1]).toMatchObject({ status: "in_progress", title: "Edit a.ts", content: [{ type: "diff" }] });
    expect(tools[2]).toMatchObject({ status: "completed", kind: "edit", locations: [{ path: "/repo/a.ts", line: 3 }], content: [{ type: "text", text: "done" }] });
    expect(r.updates.find((u) => u.type === "plan")).toEqual({
      type: "plan",
      entries: [
        { content: "step one", status: "completed", priority: "medium" },
        { content: "step two", status: "in_progress", priority: "high" },
      ],
    });
    await session.close();
  });

  it("asks for permission with the agent's options and returns the chosen one", async () => {
    const host = memoryHost({
      turns: [{ steps: [{ permission: { id: "p1", title: "Run tests", kind: "execute", rawInput: { command: "pnpm test" } } }, { permission: { id: "p2", title: "Write b.ts", kind: "edit", content: [{ diff: { path: "/repo/b.ts", newText: "x\n" } }] } }] }],
    });
    const answers = ["allow-always", "not-an-option"];
    const r = recorder({
      requestPermission: async (req) => {
        r.permissions.push(req);
        return answers.shift();
      },
    });
    const session = await host.open({ agentId: "fixture", cwd: "/repo", callbacks: r.callbacks });
    await session.prompt([{ type: "text", text: "go" }]);
    expect(r.permissions[0]).toMatchObject({ callId: "p1", title: "Run tests", kind: "execute", detail: "pnpm test" });
    expect(r.permissions[0]!.options.map((o) => o.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(r.permissions[1]!.detail).toContain("+ x");
    // An unknown option id is sent as "cancelled", never passed through.
    expect(text(r.updates)).toBe("permission:allow-alwayspermission:cancelled");
    await session.close();
  });

  it("serves file reads and writes through the callbacks, and passes refusals back", async () => {
    const host = memoryHost({ turns: [{ steps: [{ read: { path: "/repo/a.txt", line: 2, limit: 1 } }, { write: { path: "/repo/b.txt", content: "new" } }, { write: { path: "/etc/passwd", content: "x" } }] }] });
    const reads: unknown[][] = [];
    const writes: string[] = [];
    const r = recorder({
      readTextFile: async (...args) => {
        reads.push(args);
        return "line two";
      },
      writeTextFile: async (path) => {
        if (path.startsWith("/etc")) throw new Error("Blocked: outside the folder");
        writes.push(path);
      },
    });
    const session = await host.open({ agentId: "fixture", cwd: "/repo", callbacks: r.callbacks });
    await session.prompt([{ type: "text", text: "go" }]);
    expect(reads).toEqual([["/repo/a.txt", 2, 1]]);
    expect(writes).toEqual(["/repo/b.txt"]);
    expect(text(r.updates)).toMatch(/^read:line twowrite:okwrite:failed:.*Blocked: outside the folder/);
    await session.close();
  });

  it("sends attachments as resources when the agent takes them, inline otherwise", async () => {
    for (const embeddedContext of [true, false]) {
      const host = memoryHost({ embeddedContext, turns: [{ steps: [{ echo: true }] }] });
      const r = recorder();
      const session = await host.open({ agentId: "fixture", cwd: "/repo", callbacks: r.callbacks });
      await session.prompt([
        { type: "text", text: "explain" },
        { type: "resource", uri: "file:///repo/a.ts", text: "const a = 1;" },
      ]);
      expect(text(r.updates)).toBe(embeddedContext ? "echo:explain\n[resource file:///repo/a.ts]\nconst a = 1;" : 'echo:explain\n<file path="/repo/a.ts">\nconst a = 1;\n</file>');
      await session.close();
    }
  });

  it("refuses to log in for the agent", async () => {
    const closed = { count: 0 };
    const host = memoryHost({ auth: true, turns: [] }, closed);
    await expect(host.open({ agentId: "fixture", cwd: "/repo", callbacks: recorder().callbacks })).rejects.toThrow("Fixture Agent needs you to sign in first. Open /agents");
    expect(closed.count).toBe(1);
    await expect(host.open({ agentId: "nobody", cwd: "/repo", callbacks: recorder().callbacks })).rejects.toThrow(/no agent called "nobody"/);
  });

  it("cancels a prompt with session/cancel", async () => {
    const host = memoryHost({ turns: [{ steps: [{ text: "working" }, { wait: 5000 }, { text: "never" }] }] });
    const r = recorder();
    const session = await host.open({ agentId: "fixture", cwd: "/repo", callbacks: r.callbacks });
    const controller = new AbortController();
    const t0 = Date.now();
    setTimeout(() => controller.abort(), 50);
    const result = await session.prompt([{ type: "text", text: "go" }], controller.signal);
    expect(result.stopReason).toBe("cancelled");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(text(r.updates)).toBe("working");
    await session.close();
  });

  it("turns an agent error into stopReason error and loads sessions without replaying them", async () => {
    const host = memoryHost({ loadSession: true, turns: [{ steps: [{ text: "partial" }, { fail: "model overloaded" }] }] });
    const r = recorder();
    const session = await host.open({ agentId: "fixture", cwd: "/repo", resume: "old-session", callbacks: r.callbacks });
    expect(session.agentSessionId).toBe("old-session");
    // The history the agent replays on load is not shown again.
    expect(r.updates).toEqual([]);
    const result = await session.prompt([{ type: "text", text: "go" }]);
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/model overloaded|Internal error/);
    await session.close();
    // Closed sessions do not throw either.
    expect((await session.prompt([{ type: "text", text: "again" }])).stopReason).toBe("error");
  });
});

describe("ACP client (spawned process)", () => {
  it("runs a config agent as a process and stops it on close", async () => {
    const { host, spec } = spawnHost({ turns: [{ steps: [{ text: "hello from a process" }] }] });
    expect(spec).toMatchObject({ status: "ready", source: "config", command: process.execPath });
    const r = recorder();
    const session = await host.open({ agentId: "fixture", cwd: tmp(), callbacks: r.callbacks });
    const result = await session.prompt([{ type: "text", text: "hi" }]);
    expect(result.stopReason).toBe("end_turn");
    expect(text(r.updates)).toBe("hello from a process");
    await session.close();
  });

  it("reports a crash with the end of stderr", async () => {
    const { host } = spawnHost({ turns: [{ steps: [{ text: "about to crash" }, { crash: 3 }] }] });
    const session = await host.open({ agentId: "fixture", cwd: tmp(), callbacks: recorder().callbacks });
    const result = await session.prompt([{ type: "text", text: "hi" }]);
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("exited with code 3");
    expect(result.error).toContain("something went badly wrong");
    expect((await session.prompt([{ type: "text", text: "again" }])).stopReason).toBe("error");
    await session.close();
  });

  it("says so when the command is missing", async () => {
    const host = createAcpHost({ agents: () => [{ ...FIXTURE_SPEC, command: "fry-no-such-agent-xyz", installHint: "npm i -g fry-no-such-agent-xyz" }] });
    await expect(host.open({ agentId: "fixture", cwd: tmp(), callbacks: recorder().callbacks })).rejects.toThrow(/fry-no-such-agent-xyz` was not found on your PATH\. Install it with: npm i -g/);
  });
});

// ── sessions on an agent backend ─────────────────────────────────

const sessions: Session[] = [];
afterEach(() => {
  for (const s of sessions.splice(0)) s.close();
});

function agentSession(host: AgentBackendHost, extra: Partial<SessionOptions> = {}) {
  const log = extra.log ?? new EventLog(":memory:");
  const cwd = extra.cwd ?? tmp();
  const snapshots: string[] = [];
  const opts: SessionOptions = {
    log,
    provider: new ScriptedProvider(),
    model: extra.model ?? agentModel(host.get("fixture")!),
    cwd,
    version: "test",
    snapshot: () => ({ cwd }),
    instructions: false,
    jobPollMs: 0,
    agentBackends: host,
    checkpoints: {
      snapshot: async (label) => {
        snapshots.push(label);
        // Nothing changed on disk: the same snapshot, as the real store answers.
        return { id: "cp1", label };
      },
      restore: async () => ({ before: { id: "x" }, changed: [] }),
    },
    ...extra,
  };
  const session = Session.create(opts);
  sessions.push(session);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { session, seen, log, cwd, opts, snapshots };
}

function replies(session: Session): string[] {
  return session.events().flatMap((e) => (e.type === "assistant.message" ? [e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")] : []));
}

describe("Session on an agent backend", () => {
  it("runs a turn through the agent and logs it so replay and projection work", async () => {
    const host = memoryHost({
      turns: [
        {
          steps: [
            { thought: "plan first" },
            { text: "I'll edit a.ts." },
            { tool: { id: "t1", title: "Edit a.ts", kind: "edit", status: "in_progress", content: [{ diff: { path: "/x/a.ts", oldText: "a", newText: "b" } }] } },
            { plan: [{ content: "edit a.ts", status: "in_progress" }] },
            { toolUpdate: { id: "t1", status: "completed" } },
            { text: "Done." },
            { usage: { cost: 0.1 } },
          ],
        },
      ],
    });
    const { session, seen, snapshots } = agentSession(host);
    await session.prompt("edit a.ts please");
    const events = session.events();
    expect(events.map((e) => e.type)).toEqual([
      "session.started",
      "context.snapshot",
      "checkpoint.created",
      "user.message",
      "agent.session",
      "assistant.message",
      "agent.tool",
      "notice",
      "assistant.message",
      "turn.ended",
    ]);
    // The agent edited without asking Fry first: in ask mode that is said, once.
    expect(events.find((e) => e.type === "notice")).toMatchObject({ level: "warning", text: expect.stringContaining("without asking Fry first") });
    const [first, second] = events.filter((e) => e.type === "assistant.message");
    expect(first).toMatchObject({ model: "agent/fixture", stopReason: "toolUse", parts: [{ type: "thinking", text: "plan first" }, { type: "text", text: "I'll edit a.ts." }] });
    expect(second).toMatchObject({ model: "agent/fixture", stopReason: "stop", parts: [{ type: "text", text: "Done." }], usage: { cost: 0.1 } });
    expect(events.find((e) => e.type === "agent.tool")).toMatchObject({ callId: "t1", title: "Edit a.ts", kind: "edit", status: "completed", content: [{ type: "diff", path: "/x/a.ts" }] });
    expect(events.at(-1)).toMatchObject({ type: "turn.ended", reason: "done" });
    expect(session.todos).toEqual([{ content: "edit a.ts", status: "in_progress" }]);
    expect(session.stats().total.cost).toBe(0.1);

    const types = seen.map((e) => e.type);
    expect(types.filter((t) => t === "assistant.started")).toHaveLength(2);
    expect(types).toContain("todo.updated");
    const progress = seen.filter((e) => e.type === "agent.tool.progress");
    expect(progress.map((e) => (e.type === "agent.tool.progress" ? e.tool.status : ""))).toEqual(["in_progress", "completed"]);
    // The second reply view starts after the first reply is logged, so the card sits between them.
    expect(types.indexOf("agent.tool.progress")).toBeGreaterThan(types.indexOf("assistant.message"));
    expect(types.at(-1)).toBe("turn.idle");
    // Before the turn and after it, so /rewind covers what the agent changed.
    await new Promise((r) => setTimeout(r, 10));
    expect(snapshots).toEqual(["before turn", "after step"]);

    const conversation = projectConversation(events);
    expect(conversation.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
  });

  it("sends unproven work back in the same conversation, and records what the agent ran", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(cwd, "a.js"), "1;\n");
    const change = (id: string) => ({ tool: { id, title: "Edit a.js", kind: "edit" as const, status: "completed" as const, locations: [{ path: join(cwd, "a.js") }] } });
    const host = memoryHost({
      turns: [
        { steps: [change("t1"), { text: "Done." }] },
        { steps: [{ tool: { id: "t2", title: "npm test", kind: "execute" as const, status: "completed" as const, content: [{ text: "ℹ pass 2\nℹ fail 0" }] } }, { text: "Done, tests pass." }] },
      ],
    });
    const { session } = agentSession(host, { cwd, quality: { sendBack: true } });
    await session.prompt("change a.js");
    const events = session.events();
    expect(events.filter((e) => e.type === "work.returned")).toMatchObject([{ reason: "proof", text: expect.stringContaining("Run the tests for it: npm test") }]);
    expect(replies(session)).toEqual(["Done.", "Done, tests pass."]);
    expect(events.filter((e) => e.type === "turn.ended")).toHaveLength(1);
    expect(session.lastProof).toMatchObject({ verdict: "checked", sentBack: 1, checks: [{ kind: "tests", passed: 2 }] });
  });

  it("keeps one agent process across turns and closes it with the session", async () => {
    const closed = { count: 0 };
    const host = memoryHost({ turns: [{ steps: [{ text: "one" }] }, { steps: [{ text: "two" }] }] }, closed);
    const { session } = agentSession(host);
    await session.prompt("first");
    await session.prompt("second");
    expect(replies(session)).toEqual(["one", "two"]);
    expect(session.events().filter((e) => e.type === "agent.session")).toHaveLength(1);
    session.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(closed.count).toBe(1);
  });

  it("allows agent requests that an agent(<id>:<kind>) rule covers", async () => {
    const host = memoryHost({ turns: [{ steps: [{ permission: { id: "p1", title: "pnpm test", kind: "execute", rawInput: { command: "pnpm test" } } }] }] });
    const { session, seen } = agentSession(host, { rules: { allow: ["agent(fixture:execute)"] } });
    await session.prompt("run tests");
    expect(replies(session).join("")).toBe("permission:allow-once");
    expect(seen.some((e) => e.type === "permission.requested")).toBe(false);
    expect(session.events().find((e) => e.type === "permission.decided")).toMatchObject({ callId: "p1", name: "agent/fixture", decision: "allow", by: "rule", rule: "agent(fixture:execute)" });
  });

  it("rejects edits and commands in plan mode, and the hard floors in full mode", async () => {
    const script: FixtureScript = {
      turns: [
        {
          steps: [
            { permission: { id: "p1", title: "Edit a.ts", kind: "edit", locations: [{ path: "a.ts" }] } },
            { permission: { id: "p2", title: "Read a.ts", kind: "read" } },
            { permission: { id: "p3", title: "Wipe", kind: "execute", rawInput: { command: "rm -rf /" } } },
          ],
        },
      ],
    };
    const plan = agentSession(memoryHost(script), { mode: "plan" });
    await plan.session.prompt("go");
    expect(replies(plan.session).join("")).toBe("permission:reject-oncepermission:allow-oncepermission:reject-once");
    expect(plan.session.events().filter((e) => e.type === "permission.decided").map((e) => (e.type === "permission.decided" ? [e.callId, e.decision, e.by] : []))).toEqual([
      ["p1", "deny", "mode"],
      ["p3", "deny", "floor"],
    ]);

    const full = agentSession(memoryHost(script), { mode: "full" });
    await full.session.prompt("go");
    expect(replies(full.session).join("")).toBe("permission:allow-oncepermission:allow-oncepermission:reject-once");
  });

  it("asks the user through the approval panel and remembers 'allow for this session'", async () => {
    const host = memoryHost({
      turns: [
        {
          steps: [
            { permission: { id: "p1", title: "Run build", kind: "execute", rawInput: { command: "make" } } },
            { permission: { id: "p2", title: "Run build again", kind: "execute", rawInput: { command: "make" } } },
            { permission: { id: "p3", title: "Delete b.ts", kind: "delete" } },
          ],
        },
      ],
    });
    const { session, seen } = agentSession(host);
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      if (e.request.callId === "p1") session.respond("p1", { decision: "allow-session" });
      if (e.request.callId === "p3") session.respond("p3", { decision: "deny", feedback: "keep it" });
    });
    await session.prompt("build");
    const requests = seen.flatMap((e) => (e.type === "permission.requested" ? [e.request] : []));
    expect(requests.map((r) => r.callId)).toEqual(["p1", "p3"]);
    expect(requests[0]).toMatchObject({ tool: "agent", title: "[Fixture Agent] Run build", detail: "make", suggestedRule: "agent(fixture:execute)", agent: { id: "fixture" } });
    expect(requests[0]!.agent!.options.map((o) => o.optionId)).toEqual(["allow-once", "allow-always", "reject-once"]);
    expect(replies(session).join("")).toBe("permission:allow-alwayspermission:allow-oncepermission:reject-once");
    expect(session.allowedThisSession).toEqual(["agent(fixture:execute)"]);
    expect(session.events().filter((e) => e.type === "permission.decided").map((e) => (e.type === "permission.decided" ? [e.callId, e.by, e.decision] : []))).toEqual([
      ["p1", "user", "allow"],
      ["p2", "rule", "allow"],
      ["p3", "user", "deny"],
    ]);
  });

  it("checks client file access like Fry's own read and write tools", async () => {
    const cwd = tmp();
    const outside = tmp();
    writeFileSync(join(cwd, "a.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(cwd, ".env"), "SECRET=1\n");
    writeFileSync(join(cwd, "key.json"), "{}");
    writeFileSync(join(outside, "o.txt"), "outside\n");
    mkdirSync(join(cwd, ".git"));
    const host = memoryHost({
      turns: [
        {
          steps: [
            { read: { path: join(cwd, "a.txt"), line: 2, limit: 1 } },
            { read: { path: join(cwd, ".env") } },
            { read: { path: join(cwd, "key.json") } },
            { write: { path: join(cwd, "sub", "new.txt"), content: "made by the agent\n" } },
            { write: { path: join(cwd, ".git", "config"), content: "x" } },
            { write: { path: join(outside, "o.txt"), content: "changed" } },
            { read: { path: join(outside, "o.txt") } },
          ],
        },
      ],
    });
    const { session, seen } = agentSession(host, { cwd, rules: { deny: ["read(.env*)"] }, secretFiles: [join(cwd, "key.json")] });
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      // A write inside the folder that the agent never asked about is asked here; allow that one.
      const allow = e.request.tool === "read" || e.request.title.endsWith("sub/new.txt");
      session.respond(e.request.callId, { decision: allow ? "allow-once" : "deny" });
    });
    await session.prompt("files");
    const out = replies(session).join("\n");
    expect(out).toContain("read:two");
    expect(out).toMatch(/read:failed:.*read\(\.env\*\)/);
    expect(out).toMatch(/read:failed:.*secrets/);
    expect(out).toMatch(/write:ok/);
    expect(readFileSync(join(cwd, "sub", "new.txt"), "utf8")).toBe("made by the agent\n");
    expect(out).toMatch(/write:failed:.*\.git/);
    expect(out).toMatch(/write:failed:.*declined/);
    expect(readFileSync(join(outside, "o.txt"), "utf8")).toBe("outside\n");
    expect(out).toContain("read:outside");
    const asked = seen.flatMap((e) => (e.type === "permission.requested" ? [e.request.title] : []));
    expect(asked).toEqual([
      `Fixture Agent wants to write ${join("sub", "new.txt")}`,
      `Fixture Agent wants to write ${join(outside, "o.txt")}`,
      `Fixture Agent wants to read ${join(outside, "o.txt")}`,
    ]);

    // After the user allows the agent's own edit request for a file, its client-fs write to
    // that file is not asked about a second time.
    const granted = agentSession(
      memoryHost({ turns: [{ steps: [{ permission: { id: "g1", title: "Edit g.txt", kind: "edit", locations: [{ path: join(cwd, "g.txt") }] } }, { write: { path: join(cwd, "g.txt"), content: "granted\n" } }] }] }),
      { cwd },
    );
    const grantedAsks: string[] = [];
    granted.session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      grantedAsks.push(e.request.title);
      granted.session.respond(e.request.callId, { decision: "allow-once" });
    });
    await granted.session.prompt("edit g");
    expect(grantedAsks).toEqual(["[Fixture Agent] Edit g.txt"]);
    expect(readFileSync(join(cwd, "g.txt"), "utf8")).toBe("granted\n");

    const plan = agentSession(memoryHost({ turns: [{ steps: [{ write: { path: join(cwd, "p.txt"), content: "x" } }] }] }), { cwd, mode: "plan" });
    await plan.session.prompt("write");
    expect(replies(plan.session).join("")).toMatch(/write:failed:.*Plan mode/);
    expect(existsSync(join(cwd, "p.txt"))).toBe(false);
  });

  it("cancels the agent's turn on abort", async () => {
    const host = memoryHost({ turns: [{ steps: [{ text: "starting" }, { wait: 5000 }] }, { steps: [{ text: "back" }] }] });
    const { session } = agentSession(host);
    session.subscribe((e) => {
      if (e.type === "assistant.delta") setTimeout(() => session.abort(), 10);
    });
    await session.prompt("long job");
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "interrupted" });
    expect(session.events().findLast((e) => e.type === "assistant.message")).toMatchObject({ stopReason: "aborted", parts: [{ type: "text", text: "starting" }] });
  });

  it("ends the turn with the login message when the agent wants authentication", async () => {
    const { session } = agentSession(memoryHost({ auth: true, turns: [] }));
    await session.prompt("hi");
    expect(session.events().findLast((e) => e.type === "assistant.message")).toMatchObject({ stopReason: "error", error: expect.stringContaining("Fixture Agent needs you to sign in first. Open /agents") });
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "error" });
  });

  it("explains a missing backend host instead of calling the model provider", async () => {
    const host = memoryHost({ turns: [] });
    const { session } = agentSession(host, { agentBackends: undefined as unknown as AgentBackendHost });
    await session.prompt("hi");
    expect(session.events().find((e) => e.type === "notice")).toMatchObject({ level: "error" });
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "error" });
  });
});

describe("Session on a spawned agent, end to end", () => {
  it("runs, crashes cleanly, and resumes with session/load", async () => {
    const dir = tmp();
    const { host } = spawnHost({ loadSession: true, turns: [{ steps: [{ text: "first reply" }] }, { steps: [{ echo: true }] }] }, dir);
    const log = new EventLog(":memory:");
    const a = agentSession(host, { log });
    await a.session.prompt("hello");
    expect(replies(a.session)).toEqual(["first reply"]);
    const logged = a.session.events().find((e) => e.type === "agent.session");
    expect(logged).toMatchObject({ agent: "fixture", agentSessionId: expect.stringMatching(/^fixture-/) });
    const id = a.session.id;
    a.session.close();

    // A new Fry process: same log, new host. The agent loads its session; no briefing is needed.
    const { host: host2 } = spawnHost({ loadSession: true, turns: [{ steps: [{ echo: true }] }] }, dir);
    const resumed = Session.resume(id, { ...a.opts, agentBackends: host2 });
    sessions.push(resumed);
    await resumed.prompt("again");
    expect(replies(resumed).at(-1)).toBe("echo:again");
    expect(resumed.events().filter((e) => e.type === "agent.session")).toHaveLength(1);
  });

  it("starts a fresh agent session with a briefing when the agent cannot load", async () => {
    const dir = tmp();
    const { host } = spawnHost({ turns: [{ steps: [{ text: "the answer is 42" }] }] }, dir);
    const a = agentSession(host);
    await a.session.prompt("what is the answer?");
    const id = a.session.id;
    a.session.close();

    const { host: host2 } = spawnHost({ turns: [{ steps: [{ echo: true }] }] }, dir);
    const resumed = Session.resume(id, { ...a.opts, agentBackends: host2 });
    sessions.push(resumed);
    await resumed.prompt("and why?");
    const echo = replies(resumed).at(-1)!;
    expect(echo).toContain("<earlier-conversation>");
    expect(echo).toContain("User: what is the answer?");
    expect(echo).toContain("Assistant: the answer is 42");
    expect(echo.endsWith("and why?")).toBe(true);
    expect(resumed.events().filter((e) => e.type === "agent.session")).toHaveLength(2);
  });

  it("restarts a crashed agent on the next turn", async () => {
    const { host } = spawnHost({ turns: [{ steps: [{ crash: 1 }] }] });
    const a = agentSession(host);
    await a.session.prompt("crash please");
    const msg = a.session.events().findLast((e) => e.type === "assistant.message");
    expect(msg).toMatchObject({ stopReason: "error" });
    expect(msg?.type === "assistant.message" && msg.error).toContain("something went badly wrong");
    expect(a.session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "error" });
    await a.session.prompt("again");
    expect(a.session.events().filter((e) => e.type === "agent.session")).toHaveLength(2);
  });
});

describe("agent read-only mode", () => {
  it("finds a read-only mode offered as a config option or as session modes", async () => {
    const { findModeControl } = await import("../src/agents/acp-client.js");
    // opencode offers a "mode" config option with build and plan.
    expect(
      findModeControl({ configOptions: [{ id: "model", options: [{ value: "x" }] }, { id: "mode", currentValue: "build", options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }] }] }),
    ).toEqual({ kind: "config", id: "mode", readOnly: "plan", initial: "build" });
    expect(findModeControl({ modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "read-only", name: "Read only" }] } })).toEqual({
      kind: "mode",
      id: "",
      readOnly: "read-only",
      initial: "default",
    });
    expect(findModeControl({ modes: { currentModeId: "a", availableModes: [{ id: "a" }, { id: "b" }] } })).toBeUndefined();
    expect(findModeControl({})).toBeUndefined();
  });
});

describe("claude (Claude Code) backend", () => {
  const FAKE = fileURLToPath(new URL("./fixtures/claude-code.mjs", import.meta.url));
  const claudeHost = (env: Record<string, string> = {}) => {
    const spec: AgentSpec = { id: "claude", name: "Claude Agent", command: process.execPath, args: [FAKE], protocol: "claude-code", env, source: "known", status: "ready" };
    return { host: createAcpHost({ agents: () => [spec], cancelGraceMs: 500 }), spec };
  };
  const sessions: Session[] = [];
  afterEach(() => {
    for (const s of sessions.splice(0)) s.close();
  });

  it("is found when only the claude command is installed, and starts it in headless mode", () => {
    const bin = tmp();
    writeFileSync(join(bin, "claude"), "#!/bin/sh\n");
    chmodSync(join(bin, "claude"), 0o755);
    const claude = discoverAgents({ env: { PATH: bin } }).find((a) => a.id === "claude");
    expect(claude).toMatchObject({ status: "ready", command: "claude", protocol: "claude-code" });
    // Its models only, by default: Fry brings the prompt and the tools.
    expect(claude).toMatchObject({ name: "Claude", args: [], harness: "fry" });
    expect(claudeCodeArgs("s1", false)).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--session-id", "s1"]));
    expect(claudeCodeArgs("s1", true)).toEqual(expect.arrayContaining(["--resume", "s1"]));
    expect(discoverAgents({ env: { PATH: "" } }).find((a) => a.id === "claude")?.status).toBe("installable");
  });

  it("streams a reply, counts usage and keeps one claude process for the session", async () => {
    const argsFile = join(tmp(), "args.json");
    const { host, spec } = claudeHost({ FAKE_CLAUDE_ARGS: argsFile });
    const { session } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    await session.prompt("hello");
    await session.prompt("again");
    expect(replies(session)).toEqual(["echo: hello", "echo: again"]);
    expect(session.stats().total.cost).toBeCloseTo(0.02);
    expect(session.stats().total.cacheRead).toBe(200);
    const agentSessions = session.events().filter((e) => e.type === "agent.session");
    expect(agentSessions).toHaveLength(1);
    const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "manual", "--session-id"]));
  });

  it("gives claude a message in the middle of its turn, and logs it where claude took it up", async () => {
    const { host, spec } = claudeHost();
    const { session, seen } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    const done = session.prompt("slow");
    await vi.waitFor(() => expect(seen.some((e) => e.type === "agent.tool.progress")).toBe(true), { interval: 5, timeout: 3000 });
    void session.prompt("use tabs");
    // claude has it: too late to take back.
    expect(session.takeBack()).toBeUndefined();
    await done;
    expect(replies(session).at(-1)).toBe("did it, and: use tabs");
    expect(session.events().filter((e) => e.type === "user.message").map((e) => e.type === "user.message" && [e.text, e.steer ?? false])).toEqual([["slow", false], ["use tabs", true]]);
    expect(session.events().filter((e) => e.type === "turn.ended")).toHaveLength(1);
    expect(session.waiting).toEqual([]);
  });

  it("keeps the turn open when a message arrives as claude finishes, and counts both parts", async () => {
    const { host, spec } = claudeHost();
    const { session } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    const done = session.prompt("late");
    await vi.waitFor(() => expect(session.events().length + replies(session).length).toBeGreaterThan(2));
    await new Promise((r) => setTimeout(r, 60));
    void session.prompt("one more thing");
    await done;
    expect(replies(session)).toEqual(["almost done", "echo: one more thing"]);
    expect(session.events().filter((e) => e.type === "turn.ended")).toHaveLength(1);
    expect(session.stats().total.cost).toBeCloseTo(0.02);
  });

  it("takes messages back from claude when the work is stopped", async () => {
    const { host, spec } = claudeHost();
    const { session } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    const done = session.prompt("wait");
    await new Promise((r) => setTimeout(r, 300));
    void session.prompt("and this");
    expect(session.abort()).toEqual(["and this"]);
    await done;
    await session.prompt("hello");
    expect(replies(session).at(-1)).toBe("echo: hello");
    expect(replies(session).join()).not.toContain("and this");
  });

  it("sends claude's edit and command requests through Fry's approval, and shows its tool cards", async () => {
    const cwd = tmp();
    const file = join(cwd, "a.txt");
    writeFileSync(file, "old\n");
    const { host, spec } = claudeHost();
    const { session, seen } = agentSession(host, { model: agentModel(spec), cwd });
    sessions.push(session);
    const asked: string[] = [];
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      asked.push(e.request.title);
      session.respond(e.request.callId, { decision: e.request.detail === "rm -rf build" ? "deny" : "allow-once" });
    });
    await session.prompt(`edit ${file}`);
    expect(readFileSync(file, "utf8")).toBe("edited\n");
    await session.prompt("bash");
    expect(replies(session).at(-1)).toBe("deny");
    expect(asked).toEqual(["[Claude Agent] Edit a.txt", "[Claude Agent] Clean the build"]);
    const tool = session.events().find((e) => e.type === "agent.tool" && e.kind === "edit");
    expect(tool).toMatchObject({ status: "completed", content: [{ type: "diff", path: file, newText: "edited\n" }] });
    expect(seen.some((e) => e.type === "agent.tool.progress")).toBe(true);
    // Allowed by the user, so no "edited without asking" warning.
    expect(session.events().some((e) => e.type === "notice")).toBe(false);
  });

  it("lets Fry's mode answer without asking: auto-edit allows edits, plan switches claude to plan mode", async () => {
    const cwd = tmp();
    const file = join(cwd, "b.txt");
    const logFile = join(tmp(), "log.txt");
    const { host, spec } = claudeHost({ FAKE_CLAUDE_LOG: logFile });
    const { session } = agentSession(host, { model: agentModel(spec), cwd, mode: "auto-edit" });
    sessions.push(session);
    let asked = 0;
    session.subscribe((e) => {
      if (e.type === "permission.requested") asked++;
    });
    await session.prompt(`edit ${file}`);
    expect(readFileSync(file, "utf8")).toBe("edited\n");
    expect(asked).toBe(0);
    session.setMode("plan");
    await session.prompt("hi");
    session.setMode("ask");
    await session.prompt("hi again");
    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("control:set_permission_mode:plan");
    expect(log).toContain("mode:plan prompt:hi");
    expect(log).toContain("control:set_permission_mode:manual");
  });

  it("turns TodoWrite into Fry's todo list, reports errors, and stops on abort", async () => {
    const { host, spec } = claudeHost();
    const { session } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    await session.prompt("todo");
    expect(session.todos).toEqual([
      { content: "one", status: "in_progress" },
      { content: "two", status: "pending" },
    ]);
    expect(session.events().some((e) => e.type === "agent.tool" && e.title.includes("TodoWrite"))).toBe(false);

    await session.prompt("fail");
    const failed = session.events().filter((e) => e.type === "assistant.message").at(-1);
    expect(failed).toMatchObject({ stopReason: "error", error: expect.stringContaining("/login") });

    const turn = session.prompt("wait");
    await new Promise((r) => setTimeout(r, 200));
    session.abort();
    await turn;
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "interrupted" });
    await session.prompt("after");
    expect(replies(session).at(-1)).toBe("echo: after");
  });

  it("says why when claude exits", async () => {
    const { host, spec } = claudeHost();
    const { session } = agentSession(host, { model: agentModel(spec) });
    sessions.push(session);
    await session.prompt("die");
    const last = session.events().filter((e) => e.type === "assistant.message").at(-1);
    expect(last).toMatchObject({ stopReason: "error", error: expect.stringContaining("exited with code 3") });
  });
});

describe("an agent's own model", () => {
  const FAKE = fileURLToPath(new URL("./fixtures/claude-code.mjs", import.meta.url));
  const spec: AgentSpec = { id: "claude", name: "Claude Agent", command: process.execPath, args: [FAKE], protocol: "claude-code", source: "known", status: "ready" };
  const sessions: Session[] = [];
  afterEach(() => {
    for (const s of sessions.splice(0)) s.close();
  });

  it("names it in the ref: agent/<id>/<model>", () => {
    expect(agentModel(spec, "opus")).toMatchObject({ provider: "agent", id: "claude/opus", name: "Claude Agent · opus" });
    expect(agentParts({ id: "claude/opus" })).toEqual({ agentId: "claude", model: "opus" });
    expect(agentParts({ id: "opencode/opencode/big-pickle" })).toEqual({ agentId: "opencode", model: "opencode/big-pickle" });
    expect(agentParts({ id: "claude" })).toEqual({ agentId: "claude" });
  });

  it("starts claude on the chosen model, reports the model in use, and switches without a new session", async () => {
    const logFile = join(tmp(), "log.txt");
    const argsFile = join(tmp(), "args.json");
    const s = { ...spec, env: { FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_ARGS: argsFile } };
    const host = createAcpHost({ agents: () => [s], cancelGraceMs: 500 });
    expect((await host.models?.("claude", tmp()))?.map((m) => m.id)).toEqual(["fable", "opus", "sonnet", "haiku"]);
    const { session, seen } = agentSession(host, { model: agentModel(s, "opus") });
    sessions.push(session);
    await session.prompt("hi");
    expect(JSON.parse(readFileSync(argsFile, "utf8"))).toEqual(expect.arrayContaining(["--model", "opus"]));
    const reported = () => seen.flatMap((e) => (e.type === "agent.model" ? [e.model] : []));
    expect(reported()).toContain("claude-opus-5-5");

    await session.switchModel(agentModel(s, "haiku"));
    await session.prompt("again");
    expect(readFileSync(logFile, "utf8")).toContain("control:set_model:haiku");
    expect(reported().at(-1)).toBe("claude-haiku-5-5");
    // Same agent: one agent session, no compaction.
    expect(session.events().filter((e) => e.type === "agent.session")).toHaveLength(1);
    expect(session.events().some((e) => e.type === "context.compacted")).toBe(false);
    expect(replies(session)).toEqual(["echo: hi", "echo: again"]);
  });

  it("finds an ACP agent's models in its config options", async () => {
    const { findModelControl } = await import("../src/agents/acp-client.js");
    expect(
      findModelControl({ configOptions: [{ id: "model", currentValue: "a/x", options: [{ value: "a/x", name: "X" }, { value: "b/y" }] }] }),
    ).toEqual({ id: "model", current: "a/x", initial: "a/x", choices: [{ id: "a/x", name: "X" }, { id: "b/y", name: "b/y" }] });
    expect(findModelControl({})).toBeUndefined();
  });
});

describe("setting agents up", () => {
  it("installs globally when npm's folder is writable, else into ~/.local without sudo", async () => {
    const { installPlan, shellText, agentRecipe, providerRecipe } = await import("../src/agents/setup.js");
    expect(installPlan(["@github/copilot"], { npmPrefix: "/home/u/.npm-global", writable: () => true, env: { PATH: "/usr/bin" } })).toEqual({ command: ["npm", "install", "-g", "@github/copilot"], notes: [] });
    const local = installPlan(["@github/copilot"], { npmPrefix: "/usr/local", writable: () => false, home: "/home/u", env: { PATH: "/usr/bin" } });
    expect(local.command).toEqual(["npm", "install", "-g", "--prefix", "/home/u/.local", "@github/copilot"]);
    expect(local.notes.join(" ")).toMatch(/needs admin rights.*no sudo.*Add \/home\/u\/\.local\/bin to your PATH/);
    expect(installPlan(["x"], { npmPrefix: "/usr/local", writable: () => false, home: "/home/u", env: { PATH: "/home/u/.local/bin:/usr/bin" } }).notes).toHaveLength(1);
    expect(shellText(["gemini", "it's"])).toBe("gemini 'it'\\''s'");
    expect(agentRecipe("copilot")?.setup?.command).toEqual(["copilot", "login"]);
    expect(agentRecipe("claude")?.setup?.command).toEqual(["claude", "auth", "login"]);
    expect(providerRecipe("github-copilot")).toMatchObject({ agent: "copilot", keyWorks: false });
  });
});

// ── Fry's own tools for Claude Code (Phase 8: live control) ──────

describe("Fry's tools for an agent", () => {
  const FAKE = fileURLToPath(new URL("./fixtures/claude-code.mjs", import.meta.url));
  const claudeHost = (env: Record<string, string> = {}) => {
    const spec: AgentSpec = { id: "claude", name: "Claude Agent", command: process.execPath, args: [FAKE, "--tools", "Read,Bash"], protocol: "claude-code", env, source: "known", status: "ready" };
    return { host: createAcpHost({ agents: () => [spec], cancelGraceMs: 500 }), spec };
  };
  const ran: Record<string, unknown>[] = [];
  const liveAct: AnyTool = {
    name: "live_act",
    description: "Act on an app.",
    parameters: { type: "object", properties: { app: { type: "string" }, send: { type: "boolean" } }, required: ["app"] },
    kind: "exec",
    describe: (args: { app: string; send?: boolean }) => ({ subject: args.app, paths: [], title: `act on ${args.app}`, ...(args.send ? { gate: "it sends a message" } : {}) }),
    execute: async (args: Record<string, unknown>) => {
      ran.push(args);
      return { content: `did ${String(args.app)}`, images: [{ data: "aGk=", mimeType: "image/png" }] };
    },
  };
  afterEach(() => {
    ran.length = 0;
  });

  it("lets claude as a model search only when Fry cannot, as Fry's own search, and shows every file of an edit", async () => {
    const run = async (prompt: string, tools: AnyTool[], over: Partial<SessionOptions> = {}) => {
      const args = join(mkdtempSync(join(tmpdir(), "fry-args-")), "args.json");
      const { spec } = claudeHost({ FAKE_CLAUDE_ARGS: args });
      const host = createAcpHost({ agents: () => [{ ...spec, args: [FAKE], harness: "fry" }], cancelGraceMs: 500 });
      const cwd = mkdtempSync(join(tmpdir(), "fry-search-"));
      const session = Session.create({ log: new EventLog(":memory:"), provider: new ScriptedProvider(), model: { provider: "agent", id: "claude", name: "Claude", contextWindow: 200_000, maxOutput: 8000 } as SessionOptions["model"], cwd, version: "test", mode: "ask", instructions: false, snapshot: () => ({ cwd }), spillRoot: join(cwd, "spill"), redactor: new Redactor({}, ["sk-verysecret-123456"]), agentBackends: host, agentSearch: true, tools, jobPollMs: 0, ...over });
      const asked: string[] = [];
      session.subscribe((e) => {
        if (e.type !== "permission.requested") return;
        asked.push(`${e.request.title} | ${e.request.suggestedRule}`);
        session.respond(e.request.callId, { decision: "allow-once" });
      });
      await session.prompt(prompt);
      const events = session.events();
      session.close();
      const flags = JSON.parse(readFileSync(args, "utf8")) as string[];
      return { asked, own: flags[flags.indexOf("--tools") + 1], tool: events.findLast((e) => e.type === "agent.tool") as unknown as { title: string; status: string; content?: { path: string }[] } };
    };
    const free = await run("search node streams", builtinTools());
    expect(free).toMatchObject({ own: "WebSearch", asked: ["Search the web: node streams | web_search"], tool: { status: "completed" } });
    expect(await run("search what is sk-verysecret-123456", builtinTools(), { mode: "full" })).toMatchObject({ asked: [], tool: { status: "failed" } });
    expect((await run("many edits", builtinTools({ search: { kind: "searxng", url: "http://127.0.0.1:1" } }))).own).toBe("");
    expect((await run("many edits", builtinTools(), { agentSearch: false })).own).toBe("");
    const many = await run("many edits", builtinTools());
    expect(many.tool).toMatchObject({ title: "2 files: a.js, b.js", content: [{ path: "a.js" }, { path: "b.js" }] });
  });

  it("serves tools over MCP only with the token, never to a browser page", async () => {
    const server = await startToolServer({ list: () => [{ name: "t", description: "d", parameters: { properties: {} } }], call: async (_n, a, id) => ({ content: `ok ${JSON.stringify(a)} ${id}`, isError: false }) });
    try {
      const post = (body: unknown, headers: Record<string, string> = {}) =>
        fetch(server.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${server.token}`, ...headers }, body: JSON.stringify(body) });
      expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer nope" })).status).toBe(401);
      expect((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { origin: "http://evil.example" })).status).toBe(403);
      expect((await fetch(server.url, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(405);
      expect((await post({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
      const init = (await (await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).json()) as { result: { protocolVersion: string; capabilities: unknown } };
      expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
      const list = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as { result: { tools: { name: string; inputSchema: { type: string } }[] } };
      expect(list.result.tools).toEqual([{ name: "t", description: "d", inputSchema: { type: "object", properties: {} } }]);
      const call = (await (await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "t", arguments: { a: 1 }, _meta: { "claudecode/toolUseId": "tu9" } } })).json()) as { result: unknown };
      expect(call.result).toEqual({ content: [{ type: "text", text: 'ok {"a":1} tu9' }], isError: false });
      // A client that takes a stream hears something at once, and again while the tool runs.
      const stream = await post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "t", arguments: {} } }, { accept: "application/json, text/event-stream" });
      expect(stream.headers.get("content-type")).toBe("text/event-stream");
      const text = await stream.text();
      expect(text).toMatch(/^: working\n\n/);
      expect(JSON.parse(/^data: (.*)$/m.exec(text)![1]!)).toMatchObject({ id: 5, result: { content: [{ text: "ok {} undefined" }] } });
      const missing = (await (await post({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "rm" } })).json()) as { error: { message: string } };
      expect(missing.error.message).toMatch(/no tool called rm/);
    } finally {
      await server.close();
    }
  });

  it("names Fry's tools and writes claude's MCP config privately, then removes it", () => {
    expect(fryToolName("mcp__fry__live_act", ["live_act"])).toBe("live_act");
    // Only tools Fry offered: anything else under the prefix is claude's business.
    expect(fryToolName("mcp__fry__other", ["live_act"])).toBeUndefined();
    expect(fryToolName("Bash", ["live_act"])).toBeUndefined();
    const out = claudeToolArgs({ url: "http://127.0.0.1:1/mcp", token: "secret", names: ["live_act"], prompt: "Use live." }, ["--tools", "Read,Bash"]);
    const file = out.args[out.args.indexOf("--mcp-config") + 1]!;
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ mcpServers: { fry: { type: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: "Bearer secret" } } } });
    expect(out.args).toEqual(expect.arrayContaining(["--append-system-prompt", "Use live."]));
    expect(out.extra).toEqual(["--tools", "Read,Bash,mcp__fry__live_act"]);
    out.cleanup();
    expect(existsSync(file)).toBe(false);
  });

  it("runs claude's calls to attached tools through Fry's gates, on claude's own card", async () => {
    const dir = tmp();
    const argsFile = join(dir, "args.json");
    const logFile = join(dir, "log.txt");
    const { host, spec } = claudeHost({ FAKE_CLAUDE_ARGS: argsFile, FAKE_CLAUDE_LOG: logFile });
    const { session, seen } = agentSession(host, { model: agentModel(spec), mode: "full" });
    expect(session.attachedToolsReach()).toBe(true);
    await session.prompt("hello");
    // Of Fry's own tools, only those claude has nothing like.
    const toolList = () => {
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      return args[args.indexOf("--tools") + 1];
    };
    expect(toolList()).toBe("Read,Bash,mcp__fry__session_search");

    session.attachTools("live", [liveAct], "Live control is on.");
    await session.prompt('fry live_act {"app":"gedit"}');
    const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
    // Started again on the same conversation, with the tools and their prompt.
    expect(args).toEqual(expect.arrayContaining(["--mcp-config", "--append-system-prompt", "Live control is on.", "--resume"]));
    expect(args[args.indexOf("--tools") + 1]).toBe("Read,Bash,mcp__fry__session_search,mcp__fry__live_act");
    const log = readFileSync(logFile, "utf8");
    expect(log).toContain("fry-permission:allow");
    expect(log).toContain("live_act");
    expect(ran).toEqual([{ app: "gedit" }]);
    expect(replies(session).at(-1)).toBe("tool said: did gedit (+1 image)");
    // Full mode runs it without asking, and no second Fry card is drawn.
    expect(seen.filter((e) => e.type === "permission.requested")).toHaveLength(0);
    expect(seen.filter((e) => e.type === "tool.started")).toHaveLength(0);

    // A gate asks in every mode, on claude's card (its tool_use id).
    const asked: string[] = [];
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      asked.push(`${e.request.callId} ${e.request.gate}`);
      session.respond(e.request.callId, { decision: "deny" });
    });
    await session.prompt('fry live_act {"app":"gedit","send":true}');
    expect(asked).toEqual(["tu5 it sends a message"]);
    expect(ran).toHaveLength(1);
    expect(session.events().filter((e) => e.type === "permission.decided").at(-1)).toMatchObject({ callId: "tu5", name: "live_act", decision: "deny", by: "user" });

    // Detached: the next turn starts claude without them.
    session.detachTools("live");
    await session.prompt("bye");
    expect(toolList()).toBe("Read,Bash,mcp__fry__session_search");
  });

  it("offers an agent few tools, and none it has itself", () => {
    const offered = [...builtinTools({ memory: true, schedule: true }), askUserTool].filter((t) => t.offer === "agents");
    expect(offered.map((t) => t.name).sort()).toEqual(["ask_user", "memory", "schedule", "session_search"]);
    // Each costs the agent on every step: at most eight, and about 1,500 tokens together.
    expect(offered.length).toBeLessThanOrEqual(8);
    expect(Math.ceil(JSON.stringify(toolSchemas(offered)).length / 4)).toBeLessThan(1500);
  });

  describe("Claude as a model under Fry's own prompt and tools", () => {
    const harnessHost = (env: Record<string, string>) => {
      const spec: AgentSpec = { id: "claude", name: "Claude", command: process.execPath, args: [FAKE], protocol: "claude-code", harness: "fry", env, source: "known", status: "ready" };
      return { host: createAcpHost({ agents: () => [spec], cancelGraceMs: 500 }), spec };
    };

    it("replaces claude's prompt, tools and settings, in files only the user can read", () => {
      const out = claudeToolArgs({ url: "http://127.0.0.1:1/mcp", token: "secret", names: ["read"], prompt: "You are Fry.", replace: true }, []);
      const at = (flag: string) => out.args[out.args.indexOf(flag) + 1]!;
      expect(readFileSync(at("--system-prompt-file"), "utf8")).toBe("You are Fry.");
      expect(statSync(at("--system-prompt-file")).mode & 0o777).toBe(0o600);
      expect(at("--tools")).toBe("");
      expect(at("--setting-sources")).toBe("");
      expect(out.args).toEqual(expect.arrayContaining(["--strict-mcp-config", "--disable-slash-commands"]));
      expect(out.args).not.toContain("--append-system-prompt");
      out.cleanup();
      expect(existsSync(at("--system-prompt-file"))).toBe(false);
    });

    it("answers a side question in another claude, without tools", async () => {
      const dir = tmp();
      const argsFile = join(dir, "args.json");
      const { host, spec } = harnessHost({ FAKE_CLAUDE_ARGS: argsFile });
      const { session } = agentSession(host, { model: agentModel(spec), mode: "ask", cwd: tmp() });
      await session.prompt("remember the blue whale");
      const before = replies(session).length;
      const answer = await session.aside("which animal?");
      // The stand-in repeats what it was told: the account of the conversation, and the question.
      expect(answer).toContain("which animal?");
      expect(replies(session)).toHaveLength(before);
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      expect(args[args.indexOf("--tools") + 1]).toBe("");
      expect(args).not.toContain("--resume");
      expect(session.events().find((e) => e.type === "aside.answered")).toMatchObject({ question: "which animal?" });
    });

    it("runs every call in Fry, under its rules, and sends Fry's notes with the message", async () => {
      const dir = tmp();
      const cwd = tmp();
      writeFileSync(join(cwd, "a.txt"), "hello from a\n");
      const argsFile = join(dir, "args.json");
      const logFile = join(dir, "log.txt");
      const { host, spec } = harnessHost({ FAKE_CLAUDE_ARGS: argsFile, FAKE_CLAUDE_LOG: logFile });
      const { session } = agentSession(host, { model: agentModel(spec), mode: "plan", cwd });
      await session.prompt('fry read {"path":"a.txt"}');
      const log = () => readFileSync(logFile, "utf8");
      // The environment note goes along, as in Fry's own loop.
      expect(log()).toContain(`<environment>\ncwd: ${cwd}`);
      expect(replies(session).at(-1)).toContain("hello from a");
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      expect(readFileSync(argsFile, "utf8")).not.toContain("Read,Edit");
      expect(args).toContain("--system-prompt-file");
    });

    it("tells whoever answers for the user what a waiting call would do, before the log has it", async () => {
      const { host, spec } = harnessHost({});
      const { session } = agentSession(host, { model: agentModel(spec), mode: "ask", cwd: tmp() });
      const seen: unknown[] = [];
      session.subscribe((e) => {
        if (e.type !== "permission.requested") return;
        seen.push(session.approvalArgs(e.request.callId));
        queueMicrotask(() => session.respond(e.request.callId, { decision: "allow-once" }));
      });
      await session.prompt('fry write {"path":"b.txt","content":"x"}');
      expect(seen).toEqual([{ path: "b.txt", content: "x" }]);
      expect(session.approvalArgs("gone")).toBeUndefined();
    });

    it("counts its edits and commands once, and shows it the quick checks with the next result", async () => {
      const cwd = tmp();
      writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
      writeFileSync(join(cwd, "a.js"), "export const a = 1;\n");
      const { host, spec } = harnessHost({});
      const { session } = agentSession(host, { model: agentModel(spec), mode: "full", cwd, quality: { checks: true } });
      await session.prompt('fry write {"path":"new.js","content":"const a = (;"}');
      // The turn ends with the file broken: that goes back once, though the project's tests are not asked for.
      expect(session.events().filter((e) => e.type === "work.returned")).toMatchObject([{ reason: "problems", text: expect.stringContaining("SyntaxError") }]);
      // The agent gets the note, not the user's message a second time.
      expect(replies(session).at(-1)).toMatch(/^echo: <fry-check>[^]*SyntaxError/);
      expect(session.lastProof?.files).toMatchObject([{ path: "new.js" }]);
    });

    it("starts claude ahead of the first message, and only once", async () => {
      const { host, spec } = harnessHost({});
      let opened = 0;
      const counting = { ...host, get: host.get.bind(host), open: (o: Parameters<typeof host.open>[0]) => (opened++, host.open(o)) };
      const { session } = agentSession(counting as typeof host, { model: agentModel(spec), mode: "ask", cwd: tmp() });
      const warm = session.warm();
      // A message that comes while it is starting waits for that one.
      await session.prompt("hello");
      await warm;
      await session.warm();
      expect(opened).toBe(1);
      expect(replies(session)).toHaveLength(1);
    });

    it("judges its calls by Fry's mode, keeps a todo list, and does not continue a conversation that ran on claude's own prompt", async () => {
      const dir = tmp();
      const cwd = tmp();
      const argsFile = join(dir, "args.json");
      const logFile = join(dir, "log.txt");
      const { host, spec } = harnessHost({ FAKE_CLAUDE_ARGS: argsFile, FAKE_CLAUDE_LOG: logFile });
      const { session } = agentSession(host, { model: agentModel(spec), mode: "plan", cwd });
      await session.prompt('fry write {"path":"b.txt","content":"x"}');
      expect(replies(session).at(-1)).toContain("Plan mode: no file changes");
      expect(existsSync(join(cwd, "b.txt"))).toBe(false);
      // claude's own plan mode is not used: it would add its own instructions.
      expect(readFileSync(logFile, "utf8")).not.toContain("control:set_permission_mode");
      expect(readFileSync(logFile, "utf8")).toMatch(/fry-tools:.*\bbash\b.*\btask\b.*\bwrite\b/);

      session.setMode("full");
      await session.prompt('fry write {"path":"b.txt","content":"x"}');
      expect(readFileSync(join(cwd, "b.txt"), "utf8")).toBe("x");
      await session.prompt('fry todo {"todos":[{"content":"one","status":"in_progress"}]}');
      expect(session.todos).toEqual([{ content: "one", status: "in_progress" }]);
      expect(session.events().find((e) => e.type === "agent.session")).toMatchObject({ harness: "fry" });

      // The same session with Claude Code as itself: a fresh conversation, briefed.
      delete spec.harness;
      session.attachTools("live", [liveAct]);
      await session.prompt("hello");
      const args = JSON.parse(readFileSync(argsFile, "utf8")) as string[];
      expect(args).toContain("--session-id");
      expect(args).not.toContain("--resume");
      expect(args).not.toContain("--system-prompt-file");
    });

    it("tells a resumed conversation about tools attached since, as claude keeps the prompt it began with", async () => {
      const dir = tmp();
      const logFile = join(dir, "log.txt");
      const { host, spec } = harnessHost({ FAKE_CLAUDE_LOG: logFile });
      const { session } = agentSession(host, { model: agentModel(spec), mode: "full" });
      await session.prompt("hello");
      session.attachTools("live", [liveAct], "Live control is on.");
      await session.prompt("again");
      expect(readFileSync(logFile, "utf8")).toContain("<tools-update>\nLive control is on.\n</tools-update>");
    });
  });

  it("says when the model cannot take Fry's tools", async () => {
    const { session } = agentSession(memoryHost({ turns: [{ steps: [{ text: "hi" }] }] }));
    expect(session.attachedToolsReach()).toMatch(/Fixture Agent cannot use Fry's own tools/);
    session.attachTools("live", [liveAct]);
    await session.prompt("hello");
    expect(session.events().some((e) => e.type === "notice" && /cannot use Fry's own tools \(live_act\)/.test(e.text))).toBe(true);
  });
});
