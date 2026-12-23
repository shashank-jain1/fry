import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { commandSegments, effectiveCommands, hardFloorReason, isReadOnlyCommand, isReadOnlySegment, parseCommand } from "./commands.js";
import { displayPath, isInside } from "./tools/files.js";
import { nativePath, onWindows } from "./windows.js";
import type { ToolKind } from "./tools/types.js";

/** The tool that runs MCP server tools; `mcp(...)` rules match it. */
const MCP_TOOL = "mcp_call";
/** Requests from agent backends (Phase 4 §5.3); subject `<agent id>:<ACP kind>`, so `agent(claude:execute)`. */
export const AGENT_TOOL = "agent";
/** The web_fetch tool (Phase 4 §9): permission kind "fetch", subject `domain:<host>`, so `web_fetch(domain:docs.python.org)`. */
export const FETCH_TOOL = "web_fetch";
/** A web search (Phase 13 §3), Fry's own or the one claude does for Fry: the subject is the query. */
export const SEARCH_TOOL = "web_search";

/** The page tool (Phase 13 §5): subject "own" for the project's files and servers Fry started, else the site, so `page(localhost:3000)`. */
export const PAGE_TOOL = "page";

export type PermissionMode = "plan" | "ask" | "auto-edit" | "auto" | "full" | "unrestricted";
/**
 * Nothing is asked and nothing is refused: no sandbox, rules, gates or hard floors. Only the person
 * at the keyboard can turn it on, for one session (`--unrestricted`, `/mode unrestricted`). It is
 * not in PERMISSION_MODES, so config files, chats, schedules, editors and other agents cannot name it.
 */
export const UNRESTRICTED = "unrestricted" satisfies PermissionMode;
/** What to tell the person before it is turned on. */
export const UNRESTRICTED_WARNING =
  "Unrestricted mode: Fry asks nothing and refuses nothing until you leave it. It can delete anything you can delete, install software, push code, and send or buy things in your apps. No sandbox, no rules, no gates. /undo brings back files in this project only.";
/** The modes anyone may name, in Shift+Tab order. */
export const PERMISSION_MODES: PermissionMode[] = ["ask", "auto-edit", "auto", "full", "plan"];

export interface PermissionRules {
  allow?: string[];
  ask?: string[];
  deny?: string[];
  /** Ask about each command that does more than read, whatever the mode and the allow rules say. */
  commands?: "ask";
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
  /** A review gate: asked in every mode and never by the guardian (Phase 8 §10). */
  gate?: string;
}

export interface Verdict {
  decision: "allow" | "ask" | "deny";
  by: "floor" | "rule" | "mode";
  rule?: string;
  /** Why, in words the model can act on. Set for denials. */
  reason?: string;
  /** Auto mode: this "ask" comes from the mode's default, so the guardian may answer it first (Phase 6 §2). */
  reviewable?: boolean;
}

/**
 * Decide whether a tool call may run. Order: hard floors, deny rules, plan-mode limits,
 * ask rules, allow rules, then the mode's default. Hard floors cannot be loosened by any
 * rule or mode except "unrestricted", which skips every check.
 */
export function checkPermission(input: PermissionInput, mode: PermissionMode, rules: PermissionRules, home = homedir()): Verdict {
  if (mode === UNRESTRICTED) return { decision: "allow", by: "mode" };
  if ((input.tool === "edit" || input.tool === "write") && input.paths.length > 1) {
    // A change to several files is judged file by file, and the strictest answer holds for all:
    // a rule that allows one of them says nothing about the others.
    const each = input.paths.map((path) => checkPermission({ ...input, paths: [path], subject: displayPath(input.root, path) }, mode, rules, home));
    const asks = each.filter((v) => v.decision === "ask");
    // The guardian may answer for all of them only when it may answer for each.
    return each.find((v) => v.decision === "deny") ?? asks.find((v) => !v.reviewable) ?? asks[0] ?? each.find((v) => v.by === "rule") ?? each[0]!;
  }
  const floor = floorReason(input, home);
  if (floor) return { decision: "deny", by: "floor", reason: `Blocked: ${floor}. This is never allowed.` };

  const deny = matchRule(rules.deny, input, "restrict", home);
  if (deny) return { decision: "deny", by: "rule", rule: deny, reason: `Blocked by the rule "${deny}".` };

  const outside = input.paths.some((p) => !isInside(input.root, p));
  // An MCP call's subject is "server/tool", not a shell command, and the sandbox does not contain it.
  const mcp = input.tool === MCP_TOOL;
  // An agent's command is its own claim, never treated as read-only.
  const readOnlyShell = input.kind === "exec" && !mcp && input.tool !== AGENT_TOOL && isReadOnlyCommand(input.subject);

  // A read-only command that names a path outside the project reads outside it, like the read tool.
  const readsOutside = readOnlyShell && shellPathsOutside(input.subject, input.root, home);

  if (mode === "plan") {
    if (input.kind === "write") return { decision: "deny", by: "mode", reason: "Plan mode: no file changes. Describe the change instead, or ask the user to switch modes." };
    if (input.kind === "exec" && !readOnlyShell) return { decision: "deny", by: "mode", reason: "Plan mode: only read-only commands may run." };
  }

  if (input.escapesSandbox) return { decision: "ask", by: "mode" };
  if (input.gate) return { decision: "ask", by: "mode", reason: input.gate };
  // Project files that start programs (hooks, MCP servers, Fry's own settings) are always asked
  // about, whatever the rules say, and never left to the guardian.
  if (input.kind === "write" && mode !== "full") {
    const config = input.paths.find((p) => isProjectConfig(input.root, p));
    if (config) return { decision: "ask", by: "mode", reason: `${config} can make Fry or other tools run programs.` };
  }
  const ask = matchRule(rules.ask, input, "restrict", home);
  if (ask) return { decision: "ask", by: "rule", rule: ask };
  if (rules.commands === "ask" && input.kind === "exec" && !readOnlyShell) return { decision: "ask", by: "rule", rule: "commands" };
  const allow = matchRule(rules.allow, input, "allow", home);
  if (allow) return { decision: "allow", by: "rule", rule: allow };

  // Fetching a new domain is asked in every mode but full, plan included.
  const decision =
    input.tool === FETCH_TOOL || input.tool === SEARCH_TOOL || (input.tool === PAGE_TOOL && input.subject !== "own") ? (mode === "full" ? "allow" : "ask") : readsOutside && mode !== "full" ? "ask" : modeDefault(input.kind, mode, outside, readOnlyShell, input.sandboxed === true && !mcp);
  return { decision, by: "mode", ...(decision === "ask" && mode === "auto" ? { reviewable: true } : {}) };
}

/** Files in a project that make Fry, Claude Code or MCP clients run programs. */
const PROJECT_CONFIG = /^(\.fry\/|\.claude\/|\.agents\/|\.mcp\.json$|\.vscode\/(settings|tasks|launch)\.json$|\.git\/config$)/i;

function isProjectConfig(root: string, path: string): boolean {
  if (!isInside(root, path)) return false;
  const rel = relative(root, path).split(sep).join("/");
  return PROJECT_CONFIG.test(rel);
}

/** True when a word of the command is a path outside the project: absolute, `~`, or climbing out with `..`. */
export function shellPathsOutside(command: string, root: string, home: string, windows = onWindows): boolean {
  for (const segment of commandSegments(command)) {
    for (const raw of segment.words.slice(1)) {
      const word = raw.startsWith("-") && raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : raw;
      if (!word || word.startsWith("-")) continue;
      // On Windows a drive, a backslash or a share can lead anywhere. Bash may have eaten the
      // backslashes already, so such a word counts as inside only when it plainly is.
      if (windows && /^[a-z]:|\\|^\/\//i.test(word)) {
        if (/^[a-z]:[\\/]/i.test(word) && !/(^|[\\/])\.\.([\\/]|$)/.test(word) && within(root, word)) continue;
        return true;
      }
      if (!(word.startsWith("/") || word.startsWith("~") || word.split("/").includes(".."))) continue;
      if (/^\/dev\/(null|stdin|stdout|stderr|tty)$/.test(word)) continue;
      const abs = word === "~" ? home : word.startsWith("~/") ? join(home, word.slice(2)) : word.startsWith("~") ? "/" : resolve(root, windows ? nativePath(word) : word);
      if (!isInside(root, abs)) return true;
    }
  }
  return false;
}

/** Whether a full Windows path is the folder or in it, whatever the slashes and case. */
function within(root: string, path: string): boolean {
  const plain = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return plain(path) === plain(root) || plain(path).startsWith(`${plain(root)}/`);
}

function modeDefault(kind: ToolKind, mode: PermissionMode, outside: boolean, readOnlyShell: boolean, sandboxed: boolean): Verdict["decision"] {
  if (mode === "full" || kind === "meta") return "allow";
  if (kind === "read") return outside ? "ask" : "allow";
  // Auto mode starts from auto-edit's defaults; the guardian then reviews what would ask.
  const edits = mode === "auto-edit" || mode === "auto";
  // In auto-edit, a sandboxed command can do no more than the edits that mode already allows.
  if (kind === "exec") return readOnlyShell || (sandboxed && edits) ? "allow" : "ask";
  // write
  if (edits && !outside) return "allow";
  return "ask";
}

function floorReason(input: PermissionInput, home: string): string | undefined {
  if (input.tool === AGENT_TOOL) {
    if (input.kind === "exec" && input.command) return hardFloorReason(input.command, { root: input.root, home });
  } else if (input.kind === "exec" && input.tool !== MCP_TOOL) return hardFloorReason(input.subject, { root: input.root, home });
  if (input.kind === "write") {
    for (const path of input.paths) {
      const p = onWindows ? path.replaceAll("\\", "/") : path;
      if (/(^|\/)\.git\/(?!info\/exclude$)/i.test(p) || /\/\.git$/i.test(p)) return "writing inside .git directly (use git commands)";
    }
  }
  return undefined;
}

/**
 * Rules look like `bash(pnpm test*)`, `edit(src/**)`, `read(.env*)` or a bare tool name.
 * For bash, `*` matches anything. For paths, `*` matches within one folder and `**` across folders.
 * An `edit` rule also covers `write`. An `mcp` rule covers `mcp_call`, whose subject is
 * `server/tool`; there `*` matches anything, so `mcp(github/get_*)` or `mcp(github/*)`.
 *
 * Shell commands are matched one simple command at a time (split at `;`, `&&`, `||`, `|`,
 * `&` and newlines, with `$(...)`, backticks and `<(...)` as commands of their own):
 * - `use: "restrict"` (deny and ask rules): the rule applies when it matches the whole
 *   command or any one part, also once wrappers such as `env`, `sudo`, `nice`, `sh -c`, a
 *   leading `\` or a `/usr/bin/` prefix are seen through.
 * - `use: "allow"`: the rule applies only when every part matches an allow rule or is
 *   read-only, and no part redirects output to a file. A rule without `*` that equals the
 *   whole command also applies (the exact command "allow for this session" suggests).
 */
export function matchRule(rules: string[] | undefined, input: PermissionInput, use: "allow" | "restrict" = "restrict", home = homedir()): string | undefined {
  const shell = input.kind === "exec" && input.tool !== MCP_TOOL && input.tool !== AGENT_TOOL;
  const shellRules: { rule: string; pattern: string }[] = [];
  for (const rule of rules ?? []) {
    const m = /^([a-z_]+)(?:\((.*)\))?$/i.exec(rule.trim());
    if (!m) continue;
    const tool = m[1]!.toLowerCase();
    const pattern = m[2];
    // A deny or ask rule on reading also covers the other ways to read: grep, glob, and the
    // file names a shell command mentions (`read(.env*)` stops `cat .env` too).
    if (tool === "read" && use === "restrict" && pattern !== undefined && input.tool !== "read") {
      if ((input.tool === "grep" || input.tool === "glob") && pathRuleMatches(pattern, input, home)) return rule;
      if (shell && shellWords(input.subject).some((w) => pathRuleMatches(pattern, { ...input, subject: w, paths: [resolvePathWord(w, input.root, home)] }, home))) return rule;
      continue;
    }
    const toolMatches = tool === input.tool || (tool === "edit" && input.tool === "write") || (tool === "mcp" && input.tool === MCP_TOOL);
    if (!toolMatches) continue;
    if (pattern === undefined || pattern === "*" || pattern === "**") return rule;
    if (!shell && input.kind !== "exec" && input.tool !== MCP_TOOL && input.tool !== AGENT_TOOL) {
      if (pathRuleMatches(pattern, input, home)) return rule;
      continue;
    }
    if (shell) {
      shellRules.push({ rule, pattern });
      continue;
    }
    const re = input.kind === "exec" || input.tool === MCP_TOOL || input.tool === AGENT_TOOL ? commandPattern(pattern) : pathPattern(pattern);
    if (re.test(input.subject.trim())) return rule;
  }
  if (shellRules.length === 0) return undefined;
  return use === "allow" ? shellAllowed(shellRules, input.subject) : shellRestricted(shellRules, input.subject);
}

/**
 * A path rule against a file tool's input: its subject as given, and each path, absolute and (inside
 * the project) relative. `~` in the pattern is the home folder.
 */
function pathRuleMatches(pattern: string, input: PermissionInput, home: string): boolean {
  const expanded = pattern === "~" ? home : pattern.startsWith("~/") ? join(home, pattern.slice(2)) : pattern;
  // Windows takes either slash and any case, so a rule must too.
  const plain = (p: string) => (onWindows ? p.replaceAll("\\", "/").toLowerCase() : p);
  const re = pathPattern(plain(expanded));
  const candidates = new Set([input.subject.trim()]);
  for (const p of input.paths) {
    candidates.add(p);
    if (isInside(input.root, p)) candidates.add(relative(input.root, p).split(sep).join("/") || ".");
  }
  for (const c of candidates) if (re.test(plain(c))) return true;
  return false;
}

/** Words of a shell command that could be file names: arguments, and values after `=` in options. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  for (const seg of commandSegments(command)) {
    for (const raw of seg.words.slice(1)) {
      const w = raw.startsWith("-") ? (raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : "") : raw;
      if (w) words.push(w);
    }
  }
  return words;
}

function resolvePathWord(word: string, root: string, home: string): string {
  if (word === "~") return home;
  if (word.startsWith("~/")) return join(home, word.slice(2));
  return resolve(root, onWindows ? nativePath(word) : word);
}

/** A deny or ask rule: any part of the command, seen through wrappers, is enough. */
function shellRestricted(rules: { rule: string; pattern: string }[], command: string): string | undefined {
  const candidates = new Set([command.trim()]);
  for (const seg of commandSegments(command)) if (seg.words.length > 0) candidates.add(seg.words.join(" "));
  for (const e of effectiveCommands(command)) if (e.words.length > 0) candidates.add(e.words.join(" "));
  for (const { rule, pattern } of rules) {
    const re = commandPattern(pattern);
    for (const c of candidates) if (re.test(c)) return rule;
  }
  return undefined;
}

/** An allow rule: every part must be covered, by a rule or by being read-only. */
function shellAllowed(rules: { rule: string; pattern: string }[], command: string): string | undefined {
  const whole = command.trim();
  for (const { rule, pattern } of rules) if (!pattern.includes("*") && pattern.trim() === whole) return rule;
  const parsed = parseCommand(command);
  if (!parsed.complete) return undefined;
  const res = rules.map(({ rule, pattern }) => ({ rule, re: commandPattern(pattern) }));
  const used: string[] = [];
  for (const seg of parsed.details) {
    if (seg.redirectsOutput) return undefined;
    if (seg.words.length === 0) continue;
    const text = seg.words.join(" ");
    const hit = res.find((r) => r.re.test(text));
    if (hit) {
      if (!used.includes(hit.rule)) used.push(hit.rule);
    } else if (!isReadOnlySegment(seg.words)) return undefined;
  }
  return used.length > 0 ? used.join(", ") : undefined;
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

/** Commands that run whatever their arguments say: a prefix rule for them allows everything. */
const RUNS_ANY_COMMAND = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish", "env", "sudo", "doas", "su", "exec", "eval", "command", "builtin",
  "nohup", "time", "nice", "ionice", "timeout", "xargs", "setsid", "stdbuf", "busybox", "source", ".",
]);
const INTERPRETERS = new Set(["python", "python2", "python3", "node", "perl", "ruby", "php", "deno", "bun", "lua", "osascript"]);

/** The rule that "allow for this session" adds for a call. */
export function suggestRule(tool: string, kind: ToolKind, subject: string, files: readonly string[] = []): string {
  if (kind === "write" && files.length > 1) {
    // Several files: their common folder, or else the first of them only.
    const folders = files.map((f) => f.split("/").slice(0, -1));
    const shared = folders[0]!.filter((part, i) => folders.every((other) => other[i] === part && other.slice(0, i).join("/") === folders[0]!.slice(0, i).join("/")));
    return shared.join("/") === "" ? `edit(${files[0]!})` : `edit(${shared.join("/")}/**)`;
  }
  if (tool === MCP_TOOL) return `mcp(${subject})`;
  if (tool === AGENT_TOOL) return `agent(${subject})`;
  // A rule for one query would cover nothing.
  if (tool === SEARCH_TOOL) return SEARCH_TOOL;
  if (kind === "exec") {
    const whole = subject.trim();
    // Anything a prefix rule would cover too broadly gets the exact command instead.
    const exact = `bash(${whole})`;
    const parsed = parseCommand(whole);
    const segs = parsed.details.filter((d) => d.words.length > 0);
    if (!parsed.complete || segs.length === 0 || parsed.details.some((d) => d.redirectsOutput || d.hasSubstitution || d.substituted)) return exact;
    // In "cd src && pnpm test --watch" only the one part that is not read-only needs a rule.
    const active = segs.filter((d) => !isReadOnlySegment(d.words));
    const target = active.length === 1 ? active[0]! : active.length === 0 && segs.length === 1 ? segs[0]! : undefined;
    if (!target || target.input !== undefined) return exact;
    const words = target.words;
    const cmd = words[0]!;
    const name = cmd.slice(cmd.lastIndexOf("/") + 1);
    // `bash(sudo*)` or `bash(sh*)` would allow any command at all.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd) || RUNS_ANY_COMMAND.has(name)) return exact;
    const sub = words[1];
    if (INTERPRETERS.has(name)) {
      // `node -e '...'` or `python3 -c '...'` is code; `node script.js` keeps the script.
      if (sub === undefined || sub.startsWith("-")) return exact;
      return `bash(${cmd} ${sub}*)`;
    }
    // Keep the command and a subcommand-looking second word: "pnpm test --watch" becomes
    // "bash(pnpm test*)", while "touch notes.txt" becomes "bash(touch*)".
    const keepSub = sub !== undefined && /^[a-z][a-z0-9:-]*$/.test(sub);
    const prefix = words.slice(0, keepSub ? 2 : 1).join(" ");
    return `bash(${prefix}*)`;
  }
  return `${tool === "write" ? "edit" : tool}(${subject})`;
}
