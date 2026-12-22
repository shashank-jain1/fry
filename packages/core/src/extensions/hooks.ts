import { spawn } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import { gitBash, killTree, onWindows, ownGroup } from "../windows.js";
import type { PermissionMode } from "../permissions.js";
import type { HookEventName, HookOutcome, HookPayload, HookRunner } from "./types.js";

/**
 * Shell hooks with Claude Code's contract (docs/phases/phase-3-extensibility.md, section 6):
 * the same `hooks` block from `.claude/settings.json`, the same stdin JSON, tool names,
 * exit codes and JSON answers, so hooks written for Claude Code run unchanged.
 */

export interface HookCommand {
  type: "command";
  command: string;
  /** Seconds; 60 by default. */
  timeout?: number;
}

export interface HookMatcher {
  /** A regular expression tested against the whole name; empty, absent or "*" match everything. */
  matcher?: string;
  hooks: HookCommand[];
}

export type HooksConfig = Partial<Record<HookEventName, HookMatcher[]>>;

export const HOOK_EVENTS: readonly HookEventName[] = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "SubagentStop",
  "SessionStart",
  "SessionEnd",
  "PreCompact",
  "Notification",
];

const OUTPUT_CAP = 64 * 1024;
const KILL_GRACE_MS = 2_000;
/** How long to wait for the pipes to close after the hook exits (a background child may hold them). */
const CLOSE_GRACE_MS = 500;

// ── configuration ────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Read a Claude Code `hooks` object. Unknown events and hook types are skipped with a warning. */
export function parseHooksConfig(value: unknown, file: string): { config: HooksConfig; warnings: string[] } {
  const config: HooksConfig = {};
  const warnings: string[] = [];
  if (value === undefined || value === null) return { config, warnings };
  if (!isObject(value)) {
    warnings.push(`${file}: "hooks" must be an object; ignored.`);
    return { config, warnings };
  }
  for (const [event, entries] of Object.entries(value)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
      warnings.push(`${file}: unknown hook event "${event}" ignored.`);
      continue;
    }
    if (!Array.isArray(entries)) {
      warnings.push(`${file}: hooks.${event} must be a list; ignored.`);
      continue;
    }
    const matchers: HookMatcher[] = [];
    entries.forEach((entry, i) => {
      const where = `${file}: hooks.${event}[${i}]`;
      if (!isObject(entry)) {
        warnings.push(`${where} must be an object; ignored.`);
        return;
      }
      if (entry.matcher !== undefined && typeof entry.matcher !== "string") {
        warnings.push(`${where}.matcher must be a string; entry ignored.`);
        return;
      }
      if (!Array.isArray(entry.hooks)) {
        warnings.push(`${where}.hooks must be a list; entry ignored.`);
        return;
      }
      const hooks: HookCommand[] = [];
      entry.hooks.forEach((hook, j) => {
        const at = `${where}.hooks[${j}]`;
        if (!isObject(hook)) {
          warnings.push(`${at} must be an object; ignored.`);
          return;
        }
        if (hook.type !== "command") {
          warnings.push(`${at}: hook type ${JSON.stringify(hook.type)} is not supported (only "command"); ignored.`);
          return;
        }
        if (typeof hook.command !== "string" || !hook.command.trim()) {
          warnings.push(`${at}: "command" must be a non-empty string; ignored.`);
          return;
        }
        const out: HookCommand = { type: "command", command: hook.command };
        if (hook.timeout !== undefined) {
          if (typeof hook.timeout === "number" && Number.isFinite(hook.timeout) && hook.timeout > 0) out.timeout = hook.timeout;
          else warnings.push(`${at}: "timeout" must be a positive number of seconds; using the default.`);
        }
        hooks.push(out);
      });
      if (hooks.length === 0) return;
      matchers.push(typeof entry.matcher === "string" ? { matcher: entry.matcher, hooks } : { hooks });
    });
    if (matchers.length > 0) config[event as HookEventName] = matchers;
  }
  return { config, warnings };
}

/** Several sources (user, project, local) together: their entries are concatenated. */
export function mergeHooksConfigs(configs: HooksConfig[]): HooksConfig {
  const merged: HooksConfig = {};
  for (const config of configs) {
    for (const event of HOOK_EVENTS) {
      const entries = config[event];
      if (entries && entries.length > 0) merged[event] = [...(merged[event] ?? []), ...entries];
    }
  }
  return merged;
}

// ── Claude Code names ────────────────────────────────────────────

const TOOL_NAMES: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  grep: "Grep",
  glob: "Glob",
  task: "Task",
  todo: "TodoWrite",
  skill: "Skill",
};

/** The tool name a Claude Code hook expects: Bash, Read, mcp__github__get_issue, … */
export function claudeToolName(name: string, args: Record<string, unknown>): string {
  if (name === "mcp_call" && typeof args.server === "string" && typeof args.tool === "string") return `mcp__${args.server}__${args.tool}`;
  return TOOL_NAMES[name] ?? name;
}

/** The arguments as Claude Code names them: file_path (absolute), timeout in ms, subagent_type, … */
export function claudeToolInput(name: string, args: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const absolute = (p: unknown) => (typeof p === "string" ? (isAbsolute(p) ? p : resolve(cwd, p)) : p);
  const rename = (from: string, to: string, map: (v: unknown) => unknown = (v) => v): Record<string, unknown> => {
    const { [from]: value, ...rest } = args;
    return value === undefined ? rest : { [to]: map(value), ...rest };
  };
  switch (name) {
    case "bash": {
      const { timeout, background, ...rest } = args;
      return {
        ...rest,
        ...(typeof timeout === "number" ? { timeout: Math.round(timeout * 1000) } : {}),
        ...(background !== undefined ? { run_in_background: background } : {}),
      };
    }
    case "read":
    case "write":
    case "edit":
      return rename("path", "file_path", absolute);
    case "task":
      return rename("agent", "subagent_type");
    case "skill":
      return rename("name", "skill");
    case "mcp_call":
      return isObject(args.arguments) ? { ...args.arguments } : {};
    default:
      return { ...args };
  }
}

/** Fry's tool result, plus the fields Claude Code formatters read for Write and Edit. */
function claudeToolResponse(name: string, args: Record<string, unknown>, cwd: string, result: NonNullable<HookPayload["tool"]>["result"]): Record<string, unknown> {
  if (!result) return {};
  const response: Record<string, unknown> = { ...(result.details ?? {}), content: result.content, isError: result.isError };
  if (name === "write" || name === "edit") {
    const input = claudeToolInput(name, args, cwd);
    if (typeof input.file_path === "string") response.filePath = input.file_path;
    response.success = !result.isError;
  }
  return response;
}

const CLAUDE_MODES: Record<PermissionMode, string> = {
  plan: "plan",
  ask: "default",
  "auto-edit": "acceptEdits",
  auto: "acceptEdits",
  full: "bypassPermissions",
  unrestricted: "bypassPermissions",
};

/** The JSON a hook reads on stdin. */
export function hookInput(event: HookEventName, payload: HookPayload): Record<string, unknown> {
  const input: Record<string, unknown> = {
    session_id: payload.sessionId,
    transcript_path: "",
    cwd: payload.cwd,
    hook_event_name: event,
    permission_mode: CLAUDE_MODES[payload.mode] ?? payload.mode,
  };
  if (payload.tool) {
    const { name, args, result } = payload.tool;
    input.tool_name = claudeToolName(name, args);
    input.tool_input = claudeToolInput(name, args, payload.cwd);
    if (event === "PostToolUse") input.tool_response = claudeToolResponse(name, args, payload.cwd, result);
  }
  if (payload.prompt !== undefined) input.prompt = payload.prompt;
  if (event === "SessionStart" && payload.source !== undefined) input.source = payload.source;
  if (event === "PreCompact") {
    input.trigger = payload.source ?? "auto";
    input.custom_instructions = "";
  }
  if (event === "SessionEnd") input.reason = payload.source ?? "other";
  if (event === "Stop" || event === "SubagentStop") input.stop_hook_active = payload.stopActive ?? false;
  if (payload.message !== undefined) input.message = payload.message;
  return input;
}

// ── matching ─────────────────────────────────────────────────────

const regexCache = new Map<string, RegExp | null>();

/** Whole-name regex match; an invalid regex is compared as a plain string. */
export function matcherMatches(matcher: string | undefined, name: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  let re = regexCache.get(matcher);
  if (re === undefined) {
    try {
      re = new RegExp(`^(?:${matcher})$`);
    } catch {
      re = null;
    }
    regexCache.set(matcher, re);
  }
  return re ? re.test(name) : matcher === name;
}

/** What a matcher is tested against for this event; undefined when the event ignores matchers. */
function matchTarget(event: HookEventName, payload: HookPayload): string | undefined {
  switch (event) {
    case "PreToolUse":
    case "PostToolUse":
      return payload.tool ? claudeToolName(payload.tool.name, payload.tool.args) : "";
    case "SessionStart":
    case "PreCompact":
      return payload.source ?? "";
    default:
      return undefined;
  }
}

// ── running ──────────────────────────────────────────────────────

export interface HookProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  spawnError?: string;
}

class Capture {
  private chunks: Buffer[] = [];
  private size = 0;
  add(chunk: Buffer): void {
    if (this.size >= OUTPUT_CAP) return;
    const room = OUTPUT_CAP - this.size;
    const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(piece);
    this.size += piece.length;
  }
  text(): string {
    return Buffer.concat(this.chunks).toString("utf8");
  }
}

function runProcess(opts: {
  command: string;
  shell: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  input: string;
  timeoutMs: number;
  signal: AbortSignal | undefined;
}): Promise<HookProcessResult> {
  return new Promise((done) => {
    const stdout = new Capture();
    const stderr = new Capture();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opts.shell, ["-c", opts.command], { cwd: opts.cwd, env: opts.env, ...ownGroup, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      done({ code: null, signal: null, stdout: "", stderr: "", timedOut, aborted, spawnError: error instanceof Error ? error.message : String(error) });
      return;
    }

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      if (onWindows) return killTree(child.pid, sig);
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    const terminate = () => {
      killGroup("SIGTERM");
      killTimer ??= setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (spawnError?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closeTimer) clearTimeout(closeTimer);
      // Keep the SIGKILL timer only if we had to terminate and the group may still be alive.
      if (killTimer && !timedOut && !aborted) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      done({
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        stdout: stdout.text(),
        stderr: stderr.text(),
        timedOut,
        aborted,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    child.stdout?.on("data", (c: Buffer) => stdout.add(c));
    child.stderr?.on("data", (c: Buffer) => stderr.add(c));
    child.on("error", (error) => finish(error.message));
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      closeTimer = setTimeout(() => finish(), CLOSE_GRACE_MS);
    });
    child.on("close", (code, signal) => {
      exit ??= { code, signal };
      finish();
    });

    // A hook that never reads stdin closes the pipe early: ignore EPIPE.
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input);

    if (opts.signal?.aborted) onAbort();
  });
}

// ── interpreting ─────────────────────────────────────────────────

/** Events whose exit code 2 blocks something; for the others stderr is only shown to the user. */
const BLOCKING: ReadonlySet<HookEventName> = new Set(["PreToolUse", "PostToolUse", "UserPromptSubmit", "Stop", "SubagentStop"]);
const STDOUT_IS_CONTEXT: ReadonlySet<HookEventName> = new Set(["UserPromptSubmit", "SessionStart"]);

export interface SingleHookOutcome {
  decision?: "allow" | "deny" | "ask";
  reason?: string;
  block?: string;
  context?: string;
  stop?: string;
  messages: string[];
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export function interpretHookResult(event: HookEventName, command: string, result: HookProcessResult, timeoutSec: number): SingleHookOutcome {
  const out: SingleHookOutcome = { messages: [] };
  if (result.aborted) return out;
  if (result.spawnError) {
    out.messages.push(`Hook "${command}" could not start: ${result.spawnError}`);
    return out;
  }
  if (result.timedOut) {
    out.messages.push(`Hook "${command}" timed out after ${timeoutSec}s.`);
    return out;
  }
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();

  if (result.code === 0) {
    const json = parseJsonObject(stdout);
    if (!json) {
      if (STDOUT_IS_CONTEXT.has(event) && stdout) out.context = stdout;
      return out;
    }
    if (json.continue === false) out.stop = str(json.stopReason) ?? "";
    const reason = str(json.reason);
    if (json.decision === "block") {
      if (event === "PreToolUse") {
        out.decision = "deny";
        out.reason = reason ?? "blocked by hook";
      } else {
        out.block = reason?.trim() || "blocked by hook";
      }
    } else if (json.decision === "approve" && event === "PreToolUse") {
      out.decision = "allow";
      if (reason) out.reason = reason;
    }
    const specific = isObject(json.hookSpecificOutput) ? json.hookSpecificOutput : undefined;
    if (specific) {
      const decision = specific.permissionDecision;
      if (event === "PreToolUse" && (decision === "allow" || decision === "deny" || decision === "ask")) {
        out.decision = decision;
        const why = str(specific.permissionDecisionReason);
        if (why) out.reason = why;
        else delete out.reason;
      }
      const context = str(specific.additionalContext);
      if (context?.trim()) out.context = context.trim();
    }
    const systemMessage = str(json.systemMessage);
    if (systemMessage?.trim()) out.messages.push(systemMessage.trim());
    return out;
  }

  if (result.code === 2) {
    if (event === "PreToolUse") {
      out.decision = "deny";
      out.reason = stderr || "blocked by hook";
    } else if (BLOCKING.has(event)) {
      out.block = stderr || "blocked by hook";
    } else if (stderr) {
      out.messages.push(`Hook "${command}": ${stderr.slice(0, 500)}`);
    }
    return out;
  }

  const status = result.code ?? result.signal ?? "unknown";
  out.messages.push(`Hook "${command}" failed (exit ${status})${stderr ? `: ${stderr.slice(0, 500)}` : ""}`);
  return out;
}

const STRICTNESS = { allow: 1, ask: 2, deny: 3 } as const;

/** The strictest decision wins; blocks, contexts and messages are collected in configuration order. */
export function combineHookOutcomes(outcomes: SingleHookOutcome[]): HookOutcome {
  const combined: HookOutcome = { messages: [] };
  const blocks: string[] = [];
  const contexts: string[] = [];
  for (const o of outcomes) {
    if (o.decision && (!combined.decision || STRICTNESS[o.decision] > STRICTNESS[combined.decision])) {
      combined.decision = o.decision;
      if (o.reason !== undefined) combined.reason = o.reason;
      else delete combined.reason;
    }
    if (o.block !== undefined) blocks.push(o.block);
    if (o.context !== undefined) contexts.push(o.context);
    if (o.stop !== undefined && combined.stop === undefined) combined.stop = o.stop;
    combined.messages.push(...o.messages);
  }
  if (blocks.length > 0) combined.block = blocks.join("\n");
  if (contexts.length > 0) combined.context = contexts.join("\n\n");
  return combined;
}

// ── the runner ───────────────────────────────────────────────────

export interface HookRunnerOptions {
  config: HooksConfig;
  /** The workspace root, given to hooks as CLAUDE_PROJECT_DIR and FRY_PROJECT_DIR. */
  projectDir: string;
  /** Added to the process environment. */
  env?: NodeJS.ProcessEnv;
  /** Seconds; per hook unless it sets its own `timeout`. */
  defaultTimeoutSec?: number;
  /** The shell run with `-c <command>`; /bin/sh by default. */
  shell?: string;
}

export function createHookRunner(opts: HookRunnerOptions): HookRunner {
  const { config, projectDir } = opts;
  const shell = opts.shell ?? (onWindows ? (gitBash() ?? "C:\\Program Files\\Git\\bin\\bash.exe") : "/bin/sh");
  const defaultTimeout = opts.defaultTimeoutSec ?? 60;

  return {
    has(event) {
      return config[event]?.some((m) => m.hooks.length > 0) ?? false;
    },

    async run(event, payload, signal) {
      const entries = config[event];
      if (!entries || entries.length === 0 || signal?.aborted) return { messages: [] };
      const target = matchTarget(event, payload);
      // Identical commands for one event run once, as in Claude Code.
      const commands = new Map<string, HookCommand>();
      for (const entry of entries) {
        if (target !== undefined && !matcherMatches(entry.matcher, target)) continue;
        for (const hook of entry.hooks) if (!commands.has(hook.command)) commands.set(hook.command, hook);
      }
      if (commands.size === 0) return { messages: [] };

      // The session awaits this inside the scheduler: never reject.
      let input: string;
      try {
        input = `${JSON.stringify(hookInput(event, payload))}\n`;
      } catch (error) {
        return { messages: [`${event} hooks skipped: ${error instanceof Error ? error.message : String(error)}`] };
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...opts.env,
        CLAUDE_PROJECT_DIR: projectDir,
        FRY_PROJECT_DIR: projectDir,
        FRY_SESSION_ID: payload.sessionId,
      };
      const outcomes = await Promise.all(
        [...commands.values()].map(async (hook) => {
          const timeoutSec = hook.timeout ?? defaultTimeout;
          const result = await runProcess({ command: hook.command, shell, cwd: payload.cwd, env, input, timeoutMs: timeoutSec * 1000, signal });
          return interpretHookResult(event, hook.command, result, timeoutSec);
        }),
      );
      return combineHookOutcomes(outcomes);
    },
  };
}
