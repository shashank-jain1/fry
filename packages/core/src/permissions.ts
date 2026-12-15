import { homedir } from "node:os";
import { hardFloorReason, isReadOnlyCommand } from "./commands.js";
import { isInside } from "./tools/files.js";
import type { ToolKind } from "./tools/types.js";

/** The tool that runs MCP server tools; `mcp(...)` rules match it. */
const MCP_TOOL = "mcp_call";
/** Requests from agent backends (Phase 4 §5.3); subject `<agent id>:<ACP kind>`, so `agent(claude:execute)`. */
export const AGENT_TOOL = "agent";
/** The web_fetch tool (Phase 4 §9): permission kind "fetch", subject `domain:<host>`, so `web_fetch(domain:docs.python.org)`. */
export const FETCH_TOOL = "web_fetch";

export type PermissionMode = "plan" | "ask" | "auto-edit" | "full";
export const PERMISSION_MODES: PermissionMode[] = ["ask", "auto-edit", "full", "plan"];

export interface PermissionRules {
  allow?: string[];
  ask?: string[];
  deny?: string[];
}

export interface PermissionInput {
  tool: string;
  kind: ToolKind;
  /** The command for bash, a workspace-relative (or absolute) path for file tools. */
  subject: string;
  /** Absolute paths the call touches. */
  paths: string[];
  root: string;
  /** A shell command that will run in the OS sandbox. */
  sandboxed?: boolean;
  /** A shell command that asks to leave the sandbox: always asks, whatever the mode or rules. */
  escapesSandbox?: boolean;
  /** For agent backends: the command the agent says it will run, checked against the hard floors. */
  command?: string;
}

export interface Verdict {
  decision: "allow" | "ask" | "deny";
  by: "floor" | "rule" | "mode";
  rule?: string;
  /** Why, in words the model can act on. Set for denials. */
  reason?: string;
}

/**
 * Decide whether a tool call may run. Order: hard floors, deny rules, plan-mode limits,
 * ask rules, allow rules, then the mode's default. Hard floors cannot be loosened by any
 * rule or mode.
 */
export function checkPermission(input: PermissionInput, mode: PermissionMode, rules: PermissionRules, home = homedir()): Verdict {
  const floor = floorReason(input, home);
  if (floor) return { decision: "deny", by: "floor", reason: `Blocked: ${floor}. This is never allowed.` };

  const deny = matchRule(rules.deny, input);
  if (deny) return { decision: "deny", by: "rule", rule: deny, reason: `Blocked by the rule "${deny}".` };

  const outside = input.paths.some((p) => !isInside(input.root, p));
  // An MCP call's subject is "server/tool", not a shell command, and the sandbox does not contain it.
  const mcp = input.tool === MCP_TOOL;
  // An agent's command is its own claim, never treated as read-only.
  const readOnlyShell = input.kind === "exec" && !mcp && input.tool !== AGENT_TOOL && isReadOnlyCommand(input.subject);

  if (mode === "plan") {
    if (input.kind === "write") return { decision: "deny", by: "mode", reason: "Plan mode: no file changes. Describe the change instead, or ask the user to switch modes." };
    if (input.kind === "exec" && !readOnlyShell) return { decision: "deny", by: "mode", reason: "Plan mode: only read-only commands may run." };
  }

  if (input.escapesSandbox) return { decision: "ask", by: "mode" };
  const ask = matchRule(rules.ask, input);
  if (ask) return { decision: "ask", by: "rule", rule: ask };
  const allow = matchRule(rules.allow, input);
  if (allow) return { decision: "allow", by: "rule", rule: allow };

  // Fetching a new domain is asked in every mode but full, plan included.
  if (input.tool === FETCH_TOOL) return { decision: mode === "full" ? "allow" : "ask", by: "mode" };
  return { decision: modeDefault(input.kind, mode, outside, readOnlyShell, input.sandboxed === true && !mcp), by: "mode" };
}

function modeDefault(kind: ToolKind, mode: PermissionMode, outside: boolean, readOnlyShell: boolean, sandboxed: boolean): Verdict["decision"] {
  if (mode === "full" || kind === "meta") return "allow";
  if (kind === "read") return outside ? "ask" : "allow";
  // In auto-edit, a sandboxed command can do no more than the edits that mode already allows.
  if (kind === "exec") return readOnlyShell || (sandboxed && mode === "auto-edit") ? "allow" : "ask";
  // write
  if (mode === "auto-edit" && !outside) return "allow";
  return "ask";
}

function floorReason(input: PermissionInput, home: string): string | undefined {
  if (input.tool === AGENT_TOOL) {
    if (input.kind === "exec" && input.command) return hardFloorReason(input.command, { root: input.root, home });
  } else if (input.kind === "exec" && input.tool !== MCP_TOOL) return hardFloorReason(input.subject, { root: input.root, home });
  if (input.kind === "write") {
    for (const p of input.paths) {
      if (/(^|\/)\.git\/(?!info\/exclude$)/.test(p) || p.endsWith("/.git")) return "writing inside .git directly (use git commands)";
    }
  }
  return undefined;
}

/**
 * Rules look like `bash(pnpm test*)`, `edit(src/**)`, `read(.env*)` or a bare tool name.
 * For bash, `*` matches anything. For paths, `*` matches within one folder and `**` across folders.
 * An `edit` rule also covers `write`. An `mcp` rule covers `mcp_call`, whose subject is
 * `server/tool`; there `*` matches anything, so `mcp(github/get_*)` or `mcp(github/*)`.
 */
export function matchRule(rules: string[] | undefined, input: PermissionInput): string | undefined {
  for (const rule of rules ?? []) {
    const m = /^([a-z_]+)(?:\((.*)\))?$/i.exec(rule.trim());
    if (!m) continue;
    const tool = m[1]!.toLowerCase();
    const pattern = m[2];
    const toolMatches = tool === input.tool || (tool === "edit" && input.tool === "write") || (tool === "mcp" && input.tool === MCP_TOOL);
    if (!toolMatches) continue;
    if (pattern === undefined || pattern === "*" || pattern === "**") return rule;
    const re = input.kind === "exec" || input.tool === MCP_TOOL || input.tool === AGENT_TOOL ? commandPattern(pattern) : pathPattern(pattern);
    if (re.test(input.subject.trim())) return rule;
  }
  return undefined;
}

function escape(s: string): string {
  return s.replace(/[.+^${}()|[\]\\?]/g, "\\$&");
}

function commandPattern(pattern: string): RegExp {
  // "pnpm test*" matches "pnpm test" and "pnpm test --watch"; a trailing ":*" is accepted too.
  const p = pattern.replace(/:\*$/, "*");
  return new RegExp(`^${p.split("*").map(escape).join(".*")}$`, "s");
}

function pathPattern(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*" && pattern[i + 1] === "*") {
      re += ".*";
      i++;
      if (pattern[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else re += escape(c);
  }
  return new RegExp(`^${re}$`);
}

/** The rule that "allow for this session" adds for a call. */
export function suggestRule(tool: string, kind: ToolKind, subject: string): string {
  if (tool === MCP_TOOL) return `mcp(${subject})`;
  if (tool === AGENT_TOOL) return `agent(${subject})`;
  if (kind === "exec") {
    const words = subject.trim().split(/\s+/);
    // Keep the command and a subcommand-looking second word: "pnpm test --watch" becomes
    // "bash(pnpm test*)", while "touch notes.txt" becomes "bash(touch*)".
    const sub = words[1];
    const keepSub = sub !== undefined && /^[a-z][a-z0-9:-]*$/.test(sub);
    const prefix = words.slice(0, keepSub ? 2 : 1).join(" ");
    return `bash(${prefix}*)`;
  }
  return `${tool === "write" ? "edit" : tool}(${subject})`;
}
