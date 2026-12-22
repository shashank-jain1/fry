import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeToolInput,
  claudeToolName,
  createHookRunner,
  type HooksConfig,
  mergeHooksConfigs,
  parseHooksConfig,
} from "../src/extensions/hooks.js";
import type { HookEventName, HookPayload } from "../src/extensions/types.js";
import { EventLog, type LoggedEvent, Redactor, Session, type SessionEvent, type SessionOptions } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "fry-hooks-"));
}

/** Write an executable shell script and return a command that runs it. */
function script(dir: string, name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  // As a person writes it on Windows: bash eats backslashes.
  return process.platform === "win32" ? file.replaceAll("\\", "/") : file;
}

/** One event, one matcher, the given commands. */
function cfg(event: HookEventName, commands: (string | { command: string; timeout?: number })[], matcher?: string): HooksConfig {
  const hooks = commands.map((c) => (typeof c === "string" ? { type: "command" as const, command: c } : { type: "command" as const, ...c }));
  return { [event]: [matcher === undefined ? { hooks } : { matcher, hooks }] };
}

function payload(cwd: string, extra: Partial<HookPayload> = {}): HookPayload {
  return { sessionId: "ses_test", cwd, mode: "ask", ...extra };
}

const bashCall = (command: string): HookPayload["tool"] => ({ name: "bash", args: { command } });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers kill(0); check its state.
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

// ── configuration ────────────────────────────────────────────────

describe("hook configuration", () => {
  it("reads a Claude Code hooks block and warns about what it cannot use", () => {
    const { config, warnings } = parseHooksConfig(
      {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh", timeout: 30 }] }],
        PostToolUse: [
          { matcher: "Edit|Write", hooks: [{ type: "command", command: "fmt" }, { type: "prompt", prompt: "judge it" }] },
          { hooks: [{ type: "prompt", prompt: "only prompts" }] },
        ],
        Stop: [{ hooks: [{ type: "command", command: "x", timeout: -1 }] }],
        PermissionRequest: [{ hooks: [{ type: "command", command: "y" }] }],
        Notification: "nope",
      },
      "/p/.claude/settings.json",
    );
    expect(config).toEqual({
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "./check.sh", timeout: 30 }] }],
      PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "fmt" }] }],
      Stop: [{ hooks: [{ type: "command", command: "x" }] }],
    });
    expect(warnings).toHaveLength(5);
    expect(warnings.join("\n")).toContain('unknown hook event "PermissionRequest"');
    expect(warnings.join("\n")).toContain('hook type "prompt" is not supported');
    expect(warnings.every((w) => w.startsWith("/p/.claude/settings.json"))).toBe(true);
    expect(parseHooksConfig(undefined, "f")).toEqual({ config: {}, warnings: [] });
    expect(parseHooksConfig([1], "f").warnings).toHaveLength(1);
  });

  it("merges sources by concatenation, and has() reflects configured events", () => {
    const a = cfg("PreToolUse", ["a"], "Bash");
    const b: HooksConfig = { ...cfg("PreToolUse", ["b"]), ...cfg("Stop", ["s"]) };
    const merged = mergeHooksConfigs([a, b]);
    expect(merged.PreToolUse?.map((m) => m.hooks[0]?.command)).toEqual(["a", "b"]);
    const runner = createHookRunner({ config: { ...merged, PostToolUse: [] }, projectDir: "/" });
    expect(runner.has("PreToolUse")).toBe(true);
    expect(runner.has("Stop")).toBe(true);
    expect(runner.has("PostToolUse")).toBe(false);
    expect(runner.has("SessionStart")).toBe(false);
  });
});

// ── names and inputs ─────────────────────────────────────────────

describe("Claude Code tool names and inputs", () => {
  const cwd = "/work";
  it("maps every tool", () => {
    expect(claudeToolName("bash", {})).toBe("Bash");
    expect(claudeToolInput("bash", { command: "ls", timeout: 30, background: true, description: "list" }, cwd)).toEqual({
      command: "ls",
      timeout: 30_000,
      run_in_background: true,
      description: "list",
    });
    expect(claudeToolName("read", {})).toBe("Read");
    expect(claudeToolInput("read", { path: "src/a.ts", offset: 5, limit: 10 }, cwd)).toEqual({ file_path: "/work/src/a.ts", offset: 5, limit: 10 });
    expect(claudeToolInput("read", { path: "/abs/b.ts" }, cwd)).toEqual({ file_path: "/abs/b.ts" });
    expect(claudeToolName("write", {})).toBe("Write");
    expect(claudeToolInput("write", { path: "n.txt", content: "x" }, cwd)).toEqual({ file_path: "/work/n.txt", content: "x" });
    expect(claudeToolName("edit", {})).toBe("Edit");
    expect(claudeToolInput("edit", { path: "e.ts", old_string: "a", new_string: "b", replace_all: true }, cwd)).toEqual({
      file_path: "/work/e.ts",
      old_string: "a",
      new_string: "b",
      replace_all: true,
    });
    expect(claudeToolName("grep", {})).toBe("Grep");
    expect(claudeToolInput("grep", { pattern: "x", path: "src", glob: "*.ts" }, cwd)).toEqual({ pattern: "x", path: "src", glob: "*.ts" });
    expect(claudeToolName("glob", {})).toBe("Glob");
    expect(claudeToolInput("glob", { pattern: "**/*.ts" }, cwd)).toEqual({ pattern: "**/*.ts" });
    expect(claudeToolName("task", {})).toBe("Task");
    expect(claudeToolInput("task", { description: "d", prompt: "p", agent: "explore" }, cwd)).toEqual({ description: "d", prompt: "p", subagent_type: "explore" });
    expect(claudeToolName("todo", {})).toBe("TodoWrite");
    expect(claudeToolInput("todo", { todos: [{ content: "a", status: "pending" }] }, cwd)).toEqual({ todos: [{ content: "a", status: "pending" }] });
    expect(claudeToolName("skill", {})).toBe("Skill");
    expect(claudeToolInput("skill", { name: "pdf" }, cwd)).toEqual({ skill: "pdf" });
    const mcp = { server: "github", tool: "get_issue", arguments: { owner: "o", number: 3 } };
    expect(claudeToolName("mcp_call", mcp)).toBe("mcp__github__get_issue");
    expect(claudeToolInput("mcp_call", mcp, cwd)).toEqual({ owner: "o", number: 3 });
    expect(claudeToolName("session_search", { query: "q" })).toBe("session_search");
    expect(claudeToolInput("session_search", { query: "q" }, cwd)).toEqual({ query: "q" });
  });

  it("gives a hook the Claude Code stdin JSON, environment and working directory", async () => {
    const dir = tempDir();
    const cmd = script(dir, "dump.sh", `cat > "${dir}/in.json"; printf '%s\\n%s\\n%s\\n%s' "$CLAUDE_PROJECT_DIR" "$FRY_PROJECT_DIR" "$FRY_SESSION_ID" "$(pwd)" > "${dir}/env.txt"`);
    const runner = createHookRunner({ config: cfg("PreToolUse", [cmd]), projectDir: "/the/project" });
    await runner.run("PreToolUse", payload(dir, { mode: "auto-edit", tool: { name: "read", args: { path: "a.txt", limit: 3 } } }));
    expect(JSON.parse(readFileSync(join(dir, "in.json"), "utf8"))).toEqual({
      session_id: "ses_test",
      transcript_path: "",
      cwd: dir,
      hook_event_name: "PreToolUse",
      permission_mode: "acceptEdits",
      tool_name: "Read",
      tool_input: { file_path: join(dir, "a.txt"), limit: 3 },
    });
    expect(readFileSync(join(dir, "env.txt"), "utf8").split("\n")).toEqual(["/the/project", "/the/project", "ses_test", dir]);
  });

  it("maps permission modes and passes each event's fields", async () => {
    const dir = tempDir();
    const cmd = script(dir, "dump.sh", `cat >> "${dir}/in.jsonl"`);
    const all: HooksConfig = {};
    for (const e of ["PostToolUse", "UserPromptSubmit", "Stop", "SessionStart", "PreCompact", "Notification", "SessionEnd"] as const) Object.assign(all, cfg(e, [cmd]));
    const runner = createHookRunner({ config: all, projectDir: dir });
    await runner.run("PostToolUse", payload(dir, { mode: "plan", tool: { name: "write", args: { path: "w.txt", content: "x" }, result: { content: "Wrote w.txt", isError: false, details: { created: true } } } }));
    await runner.run("UserPromptSubmit", payload(dir, { mode: "full", prompt: "hello" }));
    await runner.run("Stop", payload(dir, { stopActive: true }));
    await runner.run("SessionStart", payload(dir, { source: "resume" }));
    await runner.run("PreCompact", payload(dir, { source: "manual" }));
    await runner.run("Notification", payload(dir, { message: "Fry needs your permission" }));
    await runner.run("SessionEnd", payload(dir, { source: "other" }));
    const lines = readFileSync(join(dir, "in.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l.permission_mode)).toEqual(["plan", "bypassPermissions", "default", "default", "default", "default", "default"]);
    expect(lines[0]).toMatchObject({
      tool_name: "Write",
      tool_input: { file_path: join(dir, "w.txt"), content: "x" },
      tool_response: { content: "Wrote w.txt", isError: false, created: true, filePath: join(dir, "w.txt"), success: true },
    });
    expect(lines[1]).toMatchObject({ hook_event_name: "UserPromptSubmit", prompt: "hello" });
    expect(lines[2]).toMatchObject({ hook_event_name: "Stop", stop_hook_active: true });
    expect(lines[3]).toMatchObject({ hook_event_name: "SessionStart", source: "resume" });
    expect(lines[4]).toMatchObject({ hook_event_name: "PreCompact", trigger: "manual" });
    expect(lines[5]).toMatchObject({ hook_event_name: "Notification", message: "Fry needs your permission" });
    expect(lines[6]).toMatchObject({ hook_event_name: "SessionEnd", reason: "other" });
  });
});

// ── exit codes and JSON ──────────────────────────────────────────

describe("hook answers", () => {
  const dir = tempDir();
  const run = (event: HookEventName, body: string, extra: Partial<HookPayload> = {}, name = `h${Math.random().toString(36).slice(2)}.sh`) =>
    createHookRunner({ config: cfg(event, [script(dir, name, body)]), projectDir: dir }).run(event, payload(dir, extra));

  it("exit 0 with plain stdout: context for UserPromptSubmit and SessionStart, ignored elsewhere", async () => {
    expect(await run("UserPromptSubmit", "echo '  remember the style guide  '", { prompt: "p" })).toEqual({ context: "remember the style guide", messages: [] });
    expect(await run("SessionStart", "echo 'on branch main'", { source: "startup" })).toEqual({ context: "on branch main", messages: [] });
    expect(await run("PreToolUse", "echo whatever", { tool: bashCall("ls") })).toEqual({ messages: [] });
    expect(await run("PostToolUse", "echo whatever", { tool: bashCall("ls") })).toEqual({ messages: [] });
    expect(await run("UserPromptSubmit", "true", { prompt: "p" })).toEqual({ messages: [] });
  });

  it("exit 2 blocks: deny for PreToolUse, block elsewhere, a message where nothing can be blocked", async () => {
    expect(await run("PreToolUse", "echo 'rm is not allowed' >&2; exit 2", { tool: bashCall("rm x") })).toEqual({ decision: "deny", reason: "rm is not allowed", messages: [] });
    expect(await run("PostToolUse", "echo 'lint failed' >&2; exit 2", { tool: bashCall("ls") })).toEqual({ block: "lint failed", messages: [] });
    expect(await run("UserPromptSubmit", "exit 2", { prompt: "p" })).toEqual({ block: "blocked by hook", messages: [] });
    expect(await run("Stop", "echo 'tests not run' >&2; exit 2")).toEqual({ block: "tests not run", messages: [] });
    expect(await run("SessionStart", "echo 'odd' >&2; exit 2", { source: "startup" })).toMatchObject({ messages: [expect.stringContaining("odd")] });
  });

  it("any other exit code is a non-blocking warning and nothing else", async () => {
    const long = "x".repeat(2000);
    const out = await run("PreToolUse", `echo '{"decision":"block"}'; echo boom-${long} >&2; exit 3`, { tool: bashCall("ls") }, "fails.sh");
    expect(Object.keys(out)).toEqual(["messages"]);
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]).toMatch(/^Hook ".*fails\.sh" failed \(exit 3\): boom-x+$/);
    expect(out.messages[0]!.length).toBeLessThan(500 + dir.length + 60);
    expect(await run("UserPromptSubmit", "echo context; exit 1", { prompt: "p" })).toEqual({ messages: [expect.stringMatching(/failed \(exit 1\)$/)] });
  });

  it("reads every JSON field", async () => {
    const json = (o: unknown) => `echo '${JSON.stringify(o)}'`;
    expect(await run("PostToolUse", json({ continue: false, stopReason: "build broke" }), { tool: bashCall("ls") })).toEqual({ stop: "build broke", messages: [] });
    expect(await run("Stop", json({ continue: false }))).toEqual({ stop: "", messages: [] });
    expect(await run("PostToolUse", json({ decision: "block", reason: "fix the types" }), { tool: bashCall("ls") })).toEqual({ block: "fix the types", messages: [] });
    expect(await run("UserPromptSubmit", json({ decision: "block", reason: "no secrets" }), { prompt: "p" })).toEqual({ block: "no secrets", messages: [] });
    expect(await run("PreToolUse", json({ decision: "block", reason: "old form" }), { tool: bashCall("ls") })).toEqual({ decision: "deny", reason: "old form", messages: [] });
    expect(await run("PreToolUse", json({ decision: "approve" }), { tool: bashCall("ls") })).toEqual({ decision: "allow", messages: [] });
    for (const d of ["allow", "deny", "ask"] as const) {
      const out = await run("PreToolUse", json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: d, permissionDecisionReason: `because ${d}` } }), { tool: bashCall("ls") });
      expect(out).toEqual({ decision: d, reason: `because ${d}`, messages: [] });
    }
    expect(await run("UserPromptSubmit", json({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "today is Tuesday" } }), { prompt: "p" })).toEqual({
      context: "today is Tuesday",
      messages: [],
    });
    expect(await run("PostToolUse", json({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "formatted" } }), { tool: bashCall("ls") })).toEqual({
      context: "formatted",
      messages: [],
    });
    expect(await run("PreToolUse", json({ systemMessage: "careful now" }), { tool: bashCall("ls") })).toEqual({ messages: ["careful now"] });
    // JSON on stdout replaces the plain-stdout reading.
    expect(await run("SessionStart", json({ suppressOutput: true }), { source: "startup" })).toEqual({ messages: [] });
  });

  it("caps captured output at 64 KB and survives a hook that never reads stdin", async () => {
    const big = await run("UserPromptSubmit", "head -c 1000000 /dev/zero | tr '\\0' a", { prompt: "x".repeat(2_000_000) });
    expect(big.context?.length).toBe(64 * 1024);
    const err = await run("PostToolUse", "head -c 1000000 /dev/zero | tr '\\0' b >&2; exit 2", { tool: bashCall("ls") });
    expect(err.block?.length).toBe(64 * 1024);
  });

  it("reports a hook that cannot start", async () => {
    const runner = createHookRunner({ config: cfg("Stop", ["true"]), projectDir: dir });
    const out = await runner.run("Stop", payload(join(dir, "missing-dir")));
    expect(out.messages[0]).toMatch(/could not start/);
  });
});

// ── matching ─────────────────────────────────────────────────────

describe("hook matchers", () => {
  const dir = tempDir();
  const hit = script(dir, "hit.sh", "echo '{\"systemMessage\":\"hit\"}'");
  const matched = async (matcher: string | undefined, event: HookEventName, extra: Partial<HookPayload>) =>
    (await createHookRunner({ config: cfg(event, [hit], matcher), projectDir: dir }).run(event, payload(dir, extra))).messages.length === 1;

  it("tests a regex against the whole Claude tool name", async () => {
    const tool = (name: string, args: Record<string, unknown> = {}) => ({ tool: { name, args } });
    expect(await matched("Edit|Write", "PreToolUse", tool("edit"))).toBe(true);
    expect(await matched("Edit|Write", "PostToolUse", tool("write"))).toBe(true);
    expect(await matched("Edit|Write", "PreToolUse", tool("read"))).toBe(false);
    expect(await matched("Edit", "PreToolUse", tool("MultiEdit"))).toBe(false);
    expect(await matched("Bash", "PreToolUse", tool("bash"))).toBe(true);
    expect(await matched("bash", "PreToolUse", tool("bash"))).toBe(false);
    expect(await matched("mcp__github__.*", "PreToolUse", tool("mcp_call", { server: "github", tool: "get_issue", arguments: {} }))).toBe(true);
    expect(await matched("mcp__github__.*", "PreToolUse", tool("mcp_call", { server: "gitlab", tool: "get_issue", arguments: {} }))).toBe(false);
    expect(await matched("Notebook.*", "PreToolUse", tool("bash"))).toBe(false);
    expect(await matched(undefined, "PreToolUse", tool("glob"))).toBe(true);
    expect(await matched("", "PreToolUse", tool("glob"))).toBe(true);
    expect(await matched("*", "PreToolUse", tool("glob"))).toBe(true);
    // An invalid regex is compared as a plain string.
    expect(await matched("[", "PreToolUse", tool("[") )).toBe(true);
    expect(await matched("[", "PreToolUse", tool("bash"))).toBe(false);
  });

  it("matches SessionStart and PreCompact on their source; other events ignore matchers", async () => {
    expect(await matched("startup", "SessionStart", { source: "startup" })).toBe(true);
    expect(await matched("startup", "SessionStart", { source: "resume" })).toBe(false);
    expect(await matched("manual|auto", "PreCompact", { source: "auto" })).toBe(true);
    expect(await matched("manual", "PreCompact", { source: "auto" })).toBe(false);
    expect(await matched("Bash", "Stop", {})).toBe(true);
    expect(await matched("Bash", "UserPromptSubmit", { prompt: "p" })).toBe(true);
  });
});

// ── running ──────────────────────────────────────────────────────

describe("running hooks", () => {
  it("a timeout kills the hook and its children quickly, as a non-blocking error", async () => {
    const dir = tempDir();
    const cmd = script(dir, "slow.sh", `sleep 30 & echo $! > "${dir}/child.pid"; wait`);
    const runner = createHookRunner({ config: cfg("PreToolUse", [{ command: cmd, timeout: 0.5 }]), projectDir: dir });
    const t0 = Date.now();
    const out = await runner.run("PreToolUse", payload(dir, { tool: bashCall("ls") }));
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(out).toEqual({ messages: [`Hook "${cmd}" timed out after 0.5s.`] });
    const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    expect(await waitFor(() => !alive(pid))).toBe(true);
  });

  it("the default timeout applies when a hook sets none, and SIGKILL follows a SIGTERM that is ignored", async () => {
    const dir = tempDir();
    const cmd = script(dir, "stubborn.sh", `trap '' TERM; sleep 30 & echo $! > "${dir}/child.pid"; while :; do sleep 0.1; done`);
    const runner = createHookRunner({ config: cfg("Stop", [cmd]), projectDir: dir, defaultTimeoutSec: 0.3 });
    const t0 = Date.now();
    const out = await runner.run("Stop", payload(dir));
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(out.messages[0]).toContain("timed out after 0.3s");
    const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    expect(await waitFor(() => !alive(pid))).toBe(true);
  });

  it("an abort kills the hook and returns no answer", async () => {
    const dir = tempDir();
    const cmd = script(dir, "slow.sh", `sleep 30 & echo $! > "${dir}/child.pid"; wait; echo '{"decision":"block"}'`);
    const runner = createHookRunner({ config: cfg("PostToolUse", [cmd]), projectDir: dir });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const t0 = Date.now();
    const out = await runner.run("PostToolUse", payload(dir, { tool: bashCall("ls") }), controller.signal);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(out).toEqual({ messages: [] });
    const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    expect(await waitFor(() => !alive(pid))).toBe(true);
    // Already aborted: nothing runs at all.
    expect(await runner.run("PostToolUse", payload(dir, { tool: bashCall("ls") }), AbortSignal.abort())).toEqual({ messages: [] });
  });

  it("runs identical commands once per event", async () => {
    const dir = tempDir();
    const cmd = script(dir, "count.sh", `echo run >> "${dir}/count"`);
    const config: HooksConfig = {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: cmd }] },
        { matcher: "*", hooks: [{ type: "command", command: cmd }, { type: "command", command: cmd }] },
      ],
    };
    await createHookRunner({ config, projectDir: dir }).run("PreToolUse", payload(dir, { tool: bashCall("ls") }));
    expect(readFileSync(join(dir, "count"), "utf8")).toBe("run\n");
  });

  it("runs matching hooks in parallel and the strictest answer wins", async () => {
    const dir = tempDir();
    const decide = (d: string, sleep = 0) =>
      script(dir, `${d}-${sleep}.sh`, `sleep ${sleep}; echo '{"hookSpecificOutput":{"permissionDecision":"${d}","permissionDecisionReason":"${d} says so"},"systemMessage":"${d} ran"}'`);
    const runner = (cmds: string[]) => createHookRunner({ config: cfg("PreToolUse", cmds), projectDir: dir });
    const p = payload(dir, { tool: bashCall("ls") });

    const t0 = Date.now();
    const all = await runner([decide("allow", 0.8), decide("deny", 0.8), decide("ask", 0.8)]).run("PreToolUse", p);
    // Run one after another, they would take 2.4 s.
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(all).toEqual({ decision: "deny", reason: "deny says so", messages: ["allow ran", "deny ran", "ask ran"] });
    expect(await runner([decide("allow"), decide("ask")]).run("PreToolUse", p)).toMatchObject({ decision: "ask", reason: "ask says so" });
    expect(await runner([decide("allow"), script(dir, "none.sh", "true")]).run("PreToolUse", p)).toMatchObject({ decision: "allow" });
  });

  it("joins blocks, contexts and messages and keeps the first stop", async () => {
    const dir = tempDir();
    const cmds = [
      script(dir, "a.sh", `echo '{"decision":"block","reason":"first","hookSpecificOutput":{"additionalContext":"ctx one"},"continue":false,"stopReason":"stop one"}'`),
      script(dir, "b.sh", "echo second >&2; exit 2"),
      script(dir, "c.sh", `echo '{"hookSpecificOutput":{"additionalContext":"ctx two"},"continue":false,"stopReason":"stop two"}'`),
      script(dir, "d.sh", "exit 7"),
    ];
    const out = await createHookRunner({ config: cfg("PostToolUse", cmds), projectDir: dir }).run("PostToolUse", payload(dir, { tool: bashCall("ls") }));
    expect(out.block).toBe("first\nsecond");
    expect(out.context).toBe("ctx one\n\nctx two");
    expect(out.stop).toBe("stop one");
    expect(out.messages).toEqual([expect.stringMatching(/d\.sh" failed \(exit 7\)$/)]);
  });
});

// ── the Claude Code docs' Bash command validator ─────────────────

/**
 * A Bash command validator in the spirit of the Claude Code hooks documentation example: it uses
 * only the documented contract (JSON on stdin; stderr plus exit code 2 blocks the call and is
 * shown to the model).
 */
const BASH_VALIDATOR = `#!/usr/bin/env python3
"""PreToolUse hook: steer Bash commands toward faster tools."""
import json
import re
import sys

RULES = [
    (r"\\bgrep\\b(?!.*\\|)", "Use 'rg' (ripgrep) instead of 'grep': it is faster and respects .gitignore"),
    (r"\\bfind\\s+\\S+\\s+-name\\b", "Use 'rg --files -g <pattern>' instead of 'find -name'"),
]


def problems(command):
    return [message for pattern, message in RULES if re.search(pattern, command)]


try:
    data = json.load(sys.stdin)
except json.JSONDecodeError as error:
    print(f"Invalid JSON on stdin: {error}", file=sys.stderr)
    sys.exit(1)

if data.get("tool_name") != "Bash":
    sys.exit(0)

command = data.get("tool_input", {}).get("command", "")
issues = problems(command)
if issues:
    for issue in issues:
        print(f"- {issue}", file=sys.stderr)
    # Exit code 2: block the call and show stderr to the model.
    sys.exit(2)
sys.exit(0)
`;

// ── session integration ──────────────────────────────────────────

function setup(config: HooksConfig, over: Partial<SessionOptions> = {}) {
  const cwd = over.cwd ?? tempDir();
  const provider = new ScriptedProvider();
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
    hooks: createHookRunner({ config, projectDir: cwd }),
    ...over,
  };
  const session = Session.create(opts);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { cwd, log, provider, session, seen };
}

const results = (events: LoggedEvent[]) => events.filter((e) => e.type === "tool.result");
const decided = (events: LoggedEvent[]) => events.filter((e) => e.type === "permission.decided");
const toolMessage = (provider: ScriptedProvider, i: number) => {
  const m = provider.requests[i]?.messages.find((x) => x.role === "tool");
  return m?.role === "tool" ? m.content : undefined;
};
const json = (o: unknown) => `echo '${JSON.stringify(o)}'`;
const pre = (d: string, reason = `hook says ${d}`) => json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: d, permissionDecisionReason: reason } });

describe("hooks in a session", () => {
  it("runs the Claude Code Bash validator unchanged and blocks `grep foo`", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, ".claude", "hooks"), { recursive: true });
    const file = join(cwd, ".claude", "hooks", "bash_command_validator.py");
    writeFileSync(file, BASH_VALIDATOR);
    chmodSync(file, 0o755);
    writeFileSync(
      join(cwd, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: '"$CLAUDE_PROJECT_DIR"/.claude/hooks/bash_command_validator.py' }] }] } }),
    );
    writeFileSync(join(cwd, "notes.txt"), "foo\n");
    const settings = JSON.parse(readFileSync(join(cwd, ".claude", "settings.json"), "utf8")) as { hooks: unknown };
    const { config, warnings } = parseHooksConfig(settings.hooks, join(cwd, ".claude", "settings.json"));
    expect(warnings).toEqual([]);

    const { session, provider } = setup(config, { cwd, mode: "full" });
    provider.queue(
      { calls: [{ name: "bash", args: { command: "grep foo notes.txt" } }] },
      { calls: [{ name: "bash", args: { command: "echo fine > ok.txt" } }] },
      { text: "done" },
    );
    await session.prompt("search notes");
    const [blocked, ran] = results(session.events());
    expect(blocked).toMatchObject({ isError: true });
    expect(blocked?.type === "tool.result" && blocked.content).toContain("A hook blocked this call: - Use 'rg' (ripgrep) instead of 'grep'");
    expect(toolMessage(provider, 1)).toContain("ripgrep");
    expect(ran).toMatchObject({ isError: false });
    expect(existsSync(join(cwd, "ok.txt"))).toBe(true);
    expect(decided(session.events())).toMatchObject([{ decision: "deny", by: "hook" }]);
  });

  it("PreToolUse deny: the call does not run and the model sees the reason", async () => {
    const dir = tempDir();
    const { session, provider, cwd } = setup(cfg("PreToolUse", [script(dir, "deny.sh", pre("deny", "no touching"))], "Bash"), { mode: "full" });
    provider.queue({ calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "ok" });
    await session.prompt("go");
    expect(existsSync(join(cwd, "made"))).toBe(false);
    expect(toolMessage(provider, 1)).toBe("A hook blocked this call: no touching");
    expect(decided(session.events())).toMatchObject([{ decision: "deny", by: "hook" }]);
  });

  it("PreToolUse ask forces an approval even in full mode", async () => {
    const dir = tempDir();
    const { session, provider, seen, cwd } = setup(cfg("PreToolUse", [script(dir, "ask.sh", pre("ask"))]), { mode: "full" });
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "allow-once" });
    });
    provider.queue({ calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "ok" });
    await session.prompt("go");
    expect(seen.filter((e) => e.type === "permission.requested")).toHaveLength(1);
    expect(existsSync(join(cwd, "made"))).toBe(true);
    expect(decided(session.events())).toMatchObject([{ decision: "allow", by: "user" }]);
  });

  it("PreToolUse allow skips the prompt in ask mode", async () => {
    const dir = tempDir();
    const { session, provider, seen, cwd } = setup(cfg("PreToolUse", [script(dir, "allow.sh", pre("allow"))], "Bash"), { mode: "ask" });
    provider.queue({ calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "ok" });
    await session.prompt("go");
    expect(seen.filter((e) => e.type === "permission.requested")).toHaveLength(0);
    expect(existsSync(join(cwd, "made"))).toBe(true);
    expect(decided(session.events())).toMatchObject([{ decision: "allow", by: "hook" }]);
  });

  it("PreToolUse allow never loosens plan mode, a deny rule or a hard floor", async () => {
    const dir = tempDir();
    const allow = cfg("PreToolUse", [script(dir, "allow.sh", pre("allow"))]);

    const plan = setup(allow, { mode: "plan" });
    plan.provider.queue({ calls: [{ name: "write", args: { path: "new.txt", content: "x" } }] }, { text: "ok" });
    await plan.session.prompt("write it");
    expect(existsSync(join(plan.cwd, "new.txt"))).toBe(false);
    expect(decided(plan.session.events())).toMatchObject([{ decision: "deny", by: "mode" }]);

    const rule = setup(allow, { mode: "full", rules: { deny: ["bash(touch*)"] } });
    rule.provider.queue({ calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "ok" });
    await rule.session.prompt("go");
    expect(existsSync(join(rule.cwd, "made"))).toBe(false);
    expect(decided(rule.session.events())).toMatchObject([{ decision: "deny", by: "rule" }]);

    const floor = setup(allow, { mode: "full" });
    floor.provider.queue({ calls: [{ name: "bash", args: { command: "rm -rf ~" } }] }, { text: "ok" });
    await floor.session.prompt("clean up");
    expect(decided(floor.session.events())).toMatchObject([{ decision: "deny", by: "floor" }]);
  });

  it("PostToolUse feedback is appended to the logged result", async () => {
    const dir = tempDir();
    const config: HooksConfig = {
      PostToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: script(dir, "lint.sh", "echo 'lint: 2 problems' >&2; exit 2") }] },
        { matcher: "Edit|Write", hooks: [{ type: "command", command: script(dir, "never.sh", "echo '{\"decision\":\"block\",\"reason\":\"wrong matcher\"}'") }] },
      ],
    };
    const { session, provider } = setup(config, { mode: "full" });
    provider.queue({ calls: [{ name: "bash", args: { command: "echo built" } }] }, { text: "ok" });
    await session.prompt("build");
    const [r] = results(session.events());
    expect(r?.type === "tool.result" && r.content).toBe("built\n\n[hook] lint: 2 problems");
    expect(toolMessage(provider, 1)).toBe("built\n\n[hook] lint: 2 problems");
  });

  it("PostToolUse continue:false stops the turn", async () => {
    const dir = tempDir();
    const { session, provider } = setup(cfg("PostToolUse", [script(dir, "stop.sh", json({ continue: false, stopReason: "deploy freeze" }))]), { mode: "full" });
    provider.queue({ calls: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "never sent" });
    await session.prompt("go");
    expect(provider.requests).toHaveLength(1);
    const events = session.events();
    expect(events.at(-1)).toMatchObject({ type: "turn.ended", reason: "hook" });
    expect(events.find((e) => e.type === "notice")).toMatchObject({ text: "A hook stopped the turn: deploy freeze" });
  });

  it("UserPromptSubmit can block a prompt or add context", async () => {
    const dir = tempDir();
    const gate = script(dir, "gate.sh", `if grep -q password; then echo 'Prompt contains a password' >&2; exit 2; fi; echo 'Project uses tabs.'`);
    const { session, provider } = setup(cfg("UserPromptSubmit", [gate]));
    await session.prompt("my password is hunter2");
    expect(session.events().some((e) => e.type === "user.message")).toBe(false);
    expect(provider.requests).toHaveLength(0);
    expect(session.events().find((e) => e.type === "notice")).toMatchObject({ level: "warning", text: "A hook blocked this message: Prompt contains a password" });

    provider.queue({ text: "ok" });
    await session.prompt("format the file");
    const msg = session.events().find((e) => e.type === "user.message");
    expect(msg?.type === "user.message" && msg.text).toBe("format the file\n\n<hook-context>\nProject uses tabs.\n</hook-context>");
  });

  it("a Stop hook with exit 2 sends the model back once", async () => {
    const dir = tempDir();
    const stop = script(dir, "stop.sh", `python3 -c 'import json,sys; print(json.load(sys.stdin)["stop_hook_active"])' >> "${dir}/active"; echo 'Run the tests first.' >&2; exit 2`);
    const { session, provider } = setup(cfg("Stop", [stop]));
    provider.queue({ text: "All done." }, { text: "Tests pass." });
    await session.prompt("fix it");
    expect(provider.requests).toHaveLength(2);
    expect(readFileSync(join(dir, "active"), "utf8")).toBe("False\nTrue\n");
    const last = provider.requests[1]!.messages.at(-1);
    expect(last).toMatchObject({ role: "user" });
    expect(JSON.stringify(last)).toContain('<hook-feedback event=\\"Stop\\">\\nRun the tests first.\\n</hook-feedback>');
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "done" });
  });

  it("SessionStart context goes with the first prompt only", async () => {
    const dir = tempDir();
    const start = script(dir, "start.sh", `cat > "${dir}/in.json"; echo 'Current branch: main'`);
    const { session, provider } = setup(cfg("SessionStart", [start], "startup"));
    provider.queue({ text: "hi" }, { text: "again" });
    await session.prompt("hello");
    await session.prompt("second");
    const messages = session.events().filter((e) => e.type === "user.message");
    expect(messages.map((e) => e.type === "user.message" && e.text)).toEqual(["hello\n\n<hook-context>\nCurrent branch: main\n</hook-context>", "second"]);
    expect(JSON.parse(readFileSync(join(dir, "in.json"), "utf8"))).toMatchObject({ hook_event_name: "SessionStart", source: "startup" });
  });

  it("logs hook.message for systemMessage and non-blocking failures", async () => {
    const dir = tempDir();
    const config: HooksConfig = {
      PreToolUse: [{ hooks: [{ type: "command", command: script(dir, "note.sh", json({ systemMessage: "Checked by policy" })) }] }],
      PostToolUse: [{ hooks: [{ type: "command", command: script(dir, "broken.sh", "echo 'jq: not found' >&2; exit 127") }] }],
    };
    const { session, provider } = setup(config, { mode: "full" });
    provider.queue({ calls: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "ok" });
    await session.prompt("go");
    const messages = session.events().filter((e) => e.type === "hook.message");
    expect(messages).toMatchObject([
      { event: "PreToolUse", text: "Checked by policy" },
      { event: "PostToolUse", text: expect.stringMatching(/broken\.sh" failed \(exit 127\): jq: not found$/) },
    ]);
    // The failure did not block anything, and the model never sees hook messages.
    const [r] = results(session.events());
    expect(r?.type === "tool.result" && r.content).toBe("hi");
    expect(JSON.stringify(provider.requests)).not.toContain("Checked by policy");
  });
});
