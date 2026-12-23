/**
 * Drives the user's installed `claude` (Claude Code) as an agent backend, through its own
 * headless mode: `claude -p --input-format stream-json --output-format stream-json`. One
 * process lives for the whole session and takes one user message per turn. claude signs in
 * with its own account; Fry never sees or stores its credentials.
 *
 * claude starts in its "manual" permission mode, so every edit and command it wants is sent
 * to Fry as a `can_use_tool` request and answered from Fry's mode, rules and approval panel.
 * Reads are claude's own business, as with any agent. In Fry's plan mode claude is switched to
 * its own plan mode too.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchable } from "../launch.js";
import { killTree } from "../windows.js";
import { addUsage, type Usage } from "../provider.js";
import { editedPaths, singleEdits } from "../tools/edit.js";
import { TOOL_SERVER_NAME } from "./tool-server.js";
import type { AgentBackendSession, AgentOpenOptions, AgentPermissionOption, AgentPromptBlock, AgentSpec, AgentStopReason, AgentToolsOffer, AgentUpdate } from "./types.js";

const STDERR_BYTES = 8192;
const RESULT_CLIP = 4000;

/** The flags that put claude in headless stream-json mode with Fry answering its prompts. */
export function claudeCodeArgs(sessionId: string, resume: boolean, extra: readonly string[] = [], model?: string): string[] {
  return [
    ...extra,
    ...(model ? ["--model", model] : []),
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    // claude says when it takes up a message, so Fry knows when one sent mid-turn has arrived.
    "--replay-user-messages",
    "--permission-prompt-tool",
    "stdio",
    "--permission-mode",
    "manual",
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
}

/**
 * The tools Fry gives claude by default. Its full set (subagents, skills, notebooks, plan
 * tools and more) costs about four times the prompt: "hi" took ~40k input tokens with all
 * of them and ~10k with these. `"claude": { "tools": "full" }` in config gives every tool.
 */
export const CLAUDE_LEAN_TOOLS = ["Read", "Edit", "Write", "Bash", "Glob", "Grep", "TodoWrite", "WebFetch", "WebSearch"];

/** Models claude accepts by alias. "default" leaves the choice to claude's own settings. */
export const CLAUDE_MODELS = [
  { id: "fable", name: "Fable", description: "the most capable model" },
  { id: "opus", name: "Opus", description: "strong all-rounder" },
  { id: "sonnet", name: "Sonnet", description: "fast and capable" },
  { id: "haiku", name: "Haiku", description: "fastest, cheapest" },
];

/** What claude calls one of Fry's own tools: `mcp__fry__live_act`. */
const FRY_TOOL_PREFIX = `mcp__${TOOL_SERVER_NAME}__`;

/** Fry's own tool behind a name claude uses, or undefined. */
export function fryToolName(name: string, offered: readonly string[] = []): string | undefined {
  if (!name.startsWith(FRY_TOOL_PREFIX)) return undefined;
  const rest = name.slice(FRY_TOOL_PREFIX.length);
  return offered.includes(rest) ? rest : undefined;
}

/** Folders of agents that still run. Fry may end before they do, as `fry -p` does, and nobody else removes them. */
const leftFolders = new Set<string>();
function removeLeft(): void {
  for (const dir of leftFolders) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // In use, on Windows: it stays in the temp folder.
    }
  }
}

/**
 * The flags that hand claude Fry's tools: an MCP config file (mode 0600, in a folder of its own
 * that `cleanup` removes, since it holds the server's token) and the system prompt section.
 * claude's `--tools` limits its built-in tools only; MCP tools are added to that list anyway so
 * a later claude that filters them too still sees them.
 */
export function claudeToolArgs(offer: AgentToolsOffer, extra: readonly string[]): { args: string[]; extra: string[]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "fry-mcp-"));
  const file = join(dir, "mcp.json");
  // Without an address there are no tools: a side question.
  const config = { mcpServers: offer.url === "" ? {} : { [TOOL_SERVER_NAME]: { type: "http", url: offer.url, headers: { Authorization: `Bearer ${offer.token}` } } } };
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const cleanup = () => {
    leftFolders.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  };
  if (leftFolders.size === 0 && !process.listeners("exit").includes(removeLeft)) process.on("exit", removeLeft);
  leftFolders.add(dir);
  if (offer.replace) {
    // Claude as a model only: Fry's prompt in place of claude's, Fry's tools in place of claude's,
    // and none of the user's Claude Code settings, hooks, skills, MCP servers or CLAUDE.md (Fry
    // sends the instruction files itself). The prompt goes through a file: Windows limits a
    // command line, and batch files would read some of its characters.
    const prompt = join(dir, "system.md");
    writeFileSync(prompt, offer.prompt ?? "", { mode: 0o600 });
    // A list of claude's own tools from the agent's settings would be added to the empty one.
    const own = [...extra];
    const list = own.indexOf("--tools");
    if (list >= 0) own.splice(list, 2);
    return {
      args: ["--mcp-config", file, "--strict-mcp-config", "--system-prompt-file", prompt, "--tools", offer.search ? "WebSearch" : "", "--setting-sources", "", "--disable-slash-commands"],
      extra: own,
      cleanup,
    };
  }
  const names = offer.names.map((n) => `${FRY_TOOL_PREFIX}${n}`);
  const widened = [...extra];
  const at = widened.indexOf("--tools");
  if (at >= 0 && widened[at + 1] !== undefined) widened[at + 1] = [widened[at + 1], ...names].join(",");
  return {
    args: ["--mcp-config", file, ...(offer.prompt ? ["--append-system-prompt", offer.prompt] : [])],
    extra: widened,
    cleanup,
  };
}

/** With Fry's tools in place of its own, claude must show them all to the model and keep long results whole. */
const HARNESS_ENV = { ENABLE_TOOL_SEARCH: "false", MAX_MCP_OUTPUT_TOKENS: "60000", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" };

/** Fry's tools that do what one of claude's does: their cards then look and count the same. */
const SAME_AS: Record<string, string> = { read: "Read", edit: "Edit", write: "Write", bash: "Bash", grep: "Grep", glob: "Glob", web_fetch: "WebFetch", web_search: "WebSearch", todo: "TodoWrite", task: "Task" };

/** The name a call's card goes by. */
function cardName(name: string): string {
  return name.startsWith(FRY_TOOL_PREFIX) ? (SAME_AS[name.slice(FRY_TOOL_PREFIX.length)] ?? name) : name;
}

/** claude's tools, in ACP's kinds, so Fry's rules and cards treat them like any agent's. */
export function claudeToolKind(name: string): string {
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return "edit";
  if (/^(Read|Glob|Grep|LS|NotebookRead)$/.test(name)) return "read";
  if (/^(WebFetch|WebSearch)$/.test(name)) return "fetch";
  if (/^(Bash|BashOutput|KillShell|KillBash)$/.test(name)) return "execute";
  if (name === "Task" || name === "Agent") return "think";
  return "other";
}

type Json = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function toolPath(input: Json): string | undefined {
  return str(input.file_path) ?? str(input.notebook_path) ?? (Array.isArray(input.changes) ? editedPaths(input)[0] : str(input.path));
}

/** The files a call is about. */
function toolPlaces(name: string, input: Json): { path: string }[] {
  const path = toolPath(input);
  return name === "Edit" && Array.isArray(input.changes) ? editedPaths(input).map((p) => ({ path: p })) : path ? [{ path }] : [];
}

/** A path inside the folder, relative to it; others stay absolute. */
function shortPath(cwd: string, path: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(`..${sep}`) ? rel : path;
}

/** The first of the page tool's actions: "click Pay". */
function firstStep(list: unknown): string | undefined {
  const [verb, what] = Object.entries((Array.isArray(list) ? (list[0] as Json | undefined) : undefined) ?? {})[0] ?? [];
  return verb && str(what) ? `${verb} ${str(what)}` : undefined;
}

/**
 * A tool card's title. The card already shows the kind (read, edit…), so a file tool's title
 * is just the file; for the approval panel `withName` keeps the tool's name in front.
 */
function toolTitle(name: string, input: Json, cwd: string, withName = false, description?: string): string {
  if (name.startsWith(FRY_TOOL_PREFIX)) {
    const short = name.slice(FRY_TOOL_PREFIX.length);
    const what = str(input.app) ?? str(input.query) ?? str(input.name) ?? str(input.open) ?? str(input.action) ?? firstStep(input.do);
    return what ? `${short} ${what}` : short;
  }
  const path = toolPath(input);
  if (name === "Bash") return str(input.description) ?? str(input.command) ?? "Bash";
  if (name === "Task" && str(input.description)) return `${withName ? "Helper: " : ""}${str(input.description)}`;
  const files = name === "Edit" ? editedPaths(input) : [];
  if (files.length > 1) return `${withName ? `${name} ` : ""}${files.length} files: ${files.map((f) => shortPath(cwd, f)).join(", ")}`;
  if (path) return withName ? `${name} ${shortPath(cwd, path)}` : shortPath(cwd, path);
  if (str(input.pattern)) return `${name} ${str(input.pattern)}`;
  if (str(input.url)) return `${name} ${str(input.url)}`;
  if (str(input.query)) return `${name} ${str(input.query)}`;
  return description ? `${name}: ${description}` : name;
}

function toolContent(name: string, input: Json): ({ type: "diff"; path: string; oldText?: string; newText: string } | { type: "text"; text: string })[] | undefined {
  const path = toolPath(input);
  // Fry's own edit can hold many.
  if (name === "Edit" && Array.isArray(input.changes) && input.changes.length > 0) {
    return singleEdits(input).flatMap((e) => (str(e.path) && typeof e.new_string === "string" ? [{ type: "diff" as const, path: str(e.path)!, ...(typeof e.old_string === "string" ? { oldText: e.old_string } : {}), newText: e.new_string }] : []));
  }
  if (name === "Edit" && path && typeof input.new_string === "string") {
    return [{ type: "diff", path, ...(typeof input.old_string === "string" ? { oldText: input.old_string } : {}), newText: input.new_string }];
  }
  if (name === "Write" && path && typeof input.content === "string") return [{ type: "diff", path, newText: input.content }];
  if (name === "MultiEdit" && path && Array.isArray(input.edits)) {
    return (input.edits as Json[]).flatMap((e) => (typeof e.new_string === "string" ? [{ type: "diff" as const, path, ...(typeof e.old_string === "string" ? { oldText: e.old_string } : {}), newText: e.new_string }] : []));
  }
  return undefined;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === "object" && typeof (c as Json).text === "string" ? ((c as Json).text as string) : "")).join("");
  return "";
}

function promptText(content: AgentPromptBlock[]): string {
  return content
    .map((b) => {
      if (b.type === "text") return b.text;
      let path = b.uri;
      try {
        if (b.uri.startsWith("file:")) path = fileURLToPath(b.uri);
      } catch {
        // Keep the uri.
      }
      return `<file path="${path}">\n${b.text}\n</file>`;
    })
    .join("\n\n");
}

function usageOf(result: Json): Usage | undefined {
  const u = result.usage as Json | undefined;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  if (!u && typeof result.total_cost_usd !== "number") return undefined;
  return {
    input: n(u?.input_tokens),
    output: n(u?.output_tokens),
    cacheRead: n(u?.cache_read_input_tokens),
    cacheWrite: n(u?.cache_creation_input_tokens),
    cost: n(result.total_cost_usd),
  };
}

const PERMISSION_OPTIONS: AgentPermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

interface PendingTurn {
  /** Used so far, when claude ends more than once before the turn is over. */
  usage?: Usage;
  resolve: (r: { stopReason: AgentStopReason; usage?: Usage; error?: string }) => void;
  cancelled: boolean;
}

/** Start claude for this folder and return a session; the process starts at once. */
export async function openClaudeCode(spec: AgentSpec, options: AgentOpenOptions, hostOpts: { cancelGraceMs?: number } = {}): Promise<AgentBackendSession> {
  const callbacks = options.callbacks;
  const resume = options.resume;
  const sessionId = resume ?? randomUUID();
  const group = process.platform !== "win32";
  const offered = options.tools?.names ?? [];
  const withTools = options.tools ? claudeToolArgs(options.tools, spec.args) : undefined;
  const env = { ...process.env, ...(options.tools?.replace ? HARNESS_ENV : {}), ...spec.env };
  // The spec's own arguments come first: they may start with a script for the command.
  const { file, args, ...how } = launchable(spec.command, claudeCodeArgs(sessionId, resume !== undefined, [...(withTools?.extra ?? spec.args), ...(withTools?.args ?? [])], options.model), env);
  const child: ChildProcess = spawn(file, args, {
    ...how,
    cwd: options.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: group,
    windowsHide: true,
  });
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_BYTES);
  });
  child.stdin?.on("error", () => {});

  let exitedWith: string | undefined;
  let turn: PendingTurn | undefined;
  let lastResult: string | undefined;
  /** Partial text streamed by claude; whole assistant messages then repeat it, and are skipped. */
  let streamedText = false;
  const tools = new Map<string, { name: string; title: string; kind: string; command?: string; locations?: { path: string }[]; content?: ReturnType<typeof toolContent> }>();
  const controls = new Map<string, (ok: boolean) => void>();
  /** Messages added to the running turn that claude has not taken up yet: claude's uuid → Fry's id. */
  const steering = new Map<string, string>();
  /** claude reports its cost as a running total for the process; a turn's own is the difference. */
  let costSoFar = 0;
  let controlCounter = 0;

  const exited = new Promise<string>((resolve) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      withTools?.cleanup();
      exitedWith = error.code === "ENOENT" ? `\`${spec.command}\` was not found on your PATH${spec.installHint ? `. Install it with: ${spec.installHint}` : ""}` : `Could not start \`${spec.command}\`: ${error.message}`;
      resolve(exitedWith);
    });
    child.once("exit", (code, signal) => {
      withTools?.cleanup();
      exitedWith ??= signal ? `${spec.name} was stopped (${signal})` : `${spec.name} exited with code ${code}`;
      resolve(exitedWith);
    });
  });
  void exited.then((why) => {
    for (const done of controls.values()) done(false);
    controls.clear();
    if (turn) {
      const t = turn;
      turn = undefined;
      const err = stderr.trim().split("\n").slice(-8).join("\n");
      t.resolve(t.cancelled ? { stopReason: "cancelled" } : { stopReason: "error", error: `${why}${lastResult ? `: ${lastResult}` : ""}${err ? `\n${err}` : ""}` });
    }
  });

  const send = (message: Json) => {
    if (!exitedWith) child.stdin?.write(`${JSON.stringify(message)}\n`);
  };
  const control = (request: Json): Promise<boolean> =>
    new Promise((resolve) => {
      if (exitedWith) return resolve(false);
      const id = `fry-${++controlCounter}`;
      controls.set(id, resolve);
      send({ type: "control_request", request_id: id, request });
    });
  const emit = (u: AgentUpdate) => {
    if (turn) callbacks.update(u);
  };
  /** Take back messages claude has not taken up, or it would answer them after Fry thinks it stopped. */
  const withdraw = () => {
    for (const uuid of steering.keys()) void control({ subtype: "cancel_async_message", message_uuid: uuid });
    steering.clear();
  };
  let reported: string | undefined;
  const reportModel = (model: string) => {
    if (model === reported || model.startsWith("<")) return;
    reported = model;
    emit({ type: "model", model });
  };

  const onPermission = async (id: string, request: Json) => {
    const name = str(request.tool_name) ?? "tool";
    const input = (request.input as Json | undefined) ?? {};
    // Fry's own tools are judged by Fry when the call reaches it, with its gates: not asked twice.
    if (fryToolName(name, offered)) {
      send({ type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "allow", updatedInput: input } } });
      return;
    }
    const places = toolPlaces(name, input);
    const kind = claudeToolKind(name);
    const content = toolContent(name, input);
    const detail = name === "Bash" ? str(input.command) : content?.[0]?.type === "diff" ? undefined : str(request.description);
    let optionId: string | undefined;
    try {
      optionId = await callbacks.requestPermission({
        callId: str(request.tool_use_id) ?? id,
        title: toolTitle(str(request.display_name) ?? name, input, options.cwd, true, str(request.description)),
        kind,
        ...(name === "WebSearch" && str(input.query) ? { search: [str(input.query), ...(Array.isArray(input.allowed_domains) ? input.allowed_domains.map((d) => `site:${String(d)}`) : [])].join(" ") } : {}),
        options: PERMISSION_OPTIONS,
        ...(places.length > 0 ? { locations: places } : {}),
        ...(detail ? { detail } : {}),
      });
    } catch {
      optionId = undefined;
    }
    const allow = optionId === "allow" || optionId === "allow-always";
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: id,
        response: allow
          ? { behavior: "allow", updatedInput: input }
          : { behavior: "deny", message: optionId === undefined ? "The user stopped this." : "The user declined this in Fry.", ...(optionId === undefined ? { interrupt: true } : {}) },
      },
    });
  };

  const onLine = (line: string) => {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return;
    }
    switch (m.type) {
      case "system": {
        if (m.subtype === "init" && typeof m.model === "string") reportModel(m.model);
        return;
      }
      case "control_request": {
        const request = (m.request as Json | undefined) ?? {};
        const id = str(m.request_id) ?? "";
        if (request.subtype === "can_use_tool") void onPermission(id, request);
        else send({ type: "control_response", response: { subtype: "error", request_id: id, error: `Fry does not handle ${String(request.subtype)}.` } });
        return;
      }
      case "control_response": {
        const response = (m.response as Json | undefined) ?? {};
        const id = str(response.request_id);
        const done = id ? controls.get(id) : undefined;
        if (id && done) {
          controls.delete(id);
          done(response.subtype === "success");
        }
        return;
      }
      case "stream_event": {
        if (m.parent_tool_use_id) return;
        const event = (m.event as Json | undefined) ?? {};
        if (event.type !== "content_block_delta") return;
        const delta = (event.delta as Json | undefined) ?? {};
        if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
          streamedText = true;
          emit({ type: "text", delta: delta.text });
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking) {
          emit({ type: "thinking", delta: delta.thinking });
        }
        return;
      }
      case "assistant": {
        if (m.parent_tool_use_id) return;
        const message = (m.message as Json | undefined) ?? {};
        if (typeof message.model === "string") reportModel(message.model);
        for (const block of (message.content as Json[] | undefined) ?? []) {
          if (block.type === "text" && typeof block.text === "string" && !streamedText) emit({ type: "text", delta: block.text });
          if (block.type !== "tool_use") continue;
          const name = cardName(str(block.name) ?? "tool");
          const input = (block.input as Json | undefined) ?? {};
          if (name === "TodoWrite" && Array.isArray(input.todos)) {
            const entries = (input.todos as Json[]).flatMap((t) => {
              const status = t.status === "completed" || t.status === "in_progress" ? t.status : "pending";
              return typeof t.content === "string" ? [{ content: t.content, status: status as "pending" | "in_progress" | "completed" }] : [];
            });
            emit({ type: "plan", entries });
            tools.set(str(block.id) ?? "", { name, title: "", kind: "hidden" });
            continue;
          }
          const places = toolPlaces(name, input);
          const content = toolContent(name, input);
          const state = { name, title: toolTitle(name, input, options.cwd), kind: claudeToolKind(name), ...(name === "Bash" && str(input.command) ? { command: str(input.command)! } : {}), ...(places.length > 0 ? { locations: places } : {}), ...(content ? { content } : {}) };
          const callId = str(block.id) ?? `tool-${tools.size + 1}`;
          tools.set(callId, state);
          emit({ type: "tool", callId, status: "in_progress", title: state.title, kind: state.kind, ...(state.command ? { command: state.command } : {}), ...(state.locations ? { locations: state.locations } : {}), ...(state.content ? { content: state.content } : {}) });
        }
        return;
      }
      case "user": {
        if (m.parent_tool_use_id) return;
        const steered = m.isReplay === true ? steering.get(str(m.uuid) ?? "") : undefined;
        if (steered !== undefined) {
          steering.delete(str(m.uuid)!);
          // What claude writes next is a new reply.
          streamedText = false;
          emit({ type: "steered", id: steered });
          return;
        }
        const message = (m.message as Json | undefined) ?? {};
        const content = message.content;
        if (!Array.isArray(content)) return;
        for (const block of content as Json[]) {
          if (block.type !== "tool_result") continue;
          const callId = str(block.tool_use_id) ?? "";
          const state = tools.get(callId);
          if (!state || state.kind === "hidden") continue;
          const failed = block.is_error === true;
          const text = resultText(block.content).slice(0, RESULT_CLIP);
          // A successful edit shows its diff; anything else shows what the tool returned.
          const shown = !failed && state.content ? state.content : text ? [{ type: "text" as const, text }] : undefined;
          emit({ type: "tool", callId, status: failed ? "failed" : "completed", title: state.title, kind: state.kind, ...(state.command ? { command: state.command } : {}), ...(state.locations ? { locations: state.locations } : {}), ...(shown ? { content: shown } : {}) });
        }
        return;
      }
      case "result": {
        const t = turn;
        streamedText = false;
        const latest = usageOf(m);
        if (latest) {
          const total = latest.cost;
          latest.cost = Math.max(total - costSoFar, 0);
          costSoFar = Math.max(total, costSoFar);
        }
        if (!t) return;
        const usage = t.usage && latest ? addUsage(t.usage, latest) : (latest ?? t.usage);
        // A message came in as claude finished: claude answers it by itself, as part of this turn.
        if (steering.size > 0 && !t.cancelled && m.is_error !== true) {
          if (usage) t.usage = usage;
          return;
        }
        turn = undefined;
        withdraw();
        const text = str(m.result);
        lastResult = text;
        if (t.cancelled) return t.resolve({ stopReason: "cancelled", ...(usage ? { usage } : {}) });
        const subtype = str(m.subtype);
        if (subtype === "success" && m.is_error !== true) return t.resolve({ stopReason: m.stop_reason === "max_tokens" ? "max_tokens" : "end_turn", ...(usage ? { usage } : {}) });
        if (subtype === "error_max_turns") return t.resolve({ stopReason: "max_turn_requests", ...(usage ? { usage } : {}) });
        return t.resolve({ stopReason: "error", error: text || `${spec.name} stopped with ${subtype ?? "an error"}.`, ...(usage ? { usage } : {}) });
      }
      default:
        return;
    }
  };
  if (child.stdout) createInterface({ input: child.stdout }).on("line", onLine);

  // Fail fast when the command is missing; claude itself only answers after the first message.
  await new Promise((r) => setTimeout(r, 50));
  if (exitedWith) throw new Error(exitedWith);

  const grace = hostOpts.cancelGraceMs ?? 5000;
  let closed = false;
  let readOnly = false;
  return {
    agentId: spec.id,
    agentSessionId: sessionId,
    async setModel(model) {
      if (closed || exitedWith) return false;
      return control({ subtype: "set_model", ...(model ? { model } : {}) });
    },
    async setReadOnly(on) {
      if (closed || exitedWith) return false;
      if (on === readOnly) return true;
      const ok = await control({ subtype: "set_permission_mode", mode: on ? "plan" : "manual" });
      if (ok) readOnly = on;
      return ok;
    },
    prompt(content, signal) {
      if (closed) return Promise.resolve({ stopReason: "error" as const, error: `${spec.name} is closed.` });
      if (exitedWith) return Promise.resolve({ stopReason: "error" as const, error: `${exitedWith}${lastResult ? `: ${lastResult}` : ""}` });
      if (turn) return Promise.resolve({ stopReason: "error" as const, error: `${spec.name} is still answering.` });
      return new Promise((resolve) => {
        const pending: PendingTurn = { resolve, cancelled: false };
        turn = pending;
        tools.clear();
        streamedText = false;
        // Said again each turn, so a status line that missed it catches up.
        if (reported) callbacks.update({ type: "model", model: reported });
        const onAbort = () => {
          pending.cancelled = true;
          withdraw();
          void control({ subtype: "interrupt" });
          // claude normally ends the turn with a result at once; don't wait forever.
          setTimeout(() => {
            if (turn === pending) {
              turn = undefined;
              resolve({ stopReason: "cancelled" });
            }
          }, grace).unref();
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        send({ type: "user", message: { role: "user", content: promptText(content) }, parent_tool_use_id: null, session_id: sessionId });
      });
    },
    steer(id, content) {
      if (closed || exitedWith || !turn || turn.cancelled) return false;
      const uuid = randomUUID();
      steering.set(uuid, id);
      send({ type: "user", uuid, message: { role: "user", content: promptText(content) }, parent_tool_use_id: null, session_id: sessionId });
      return true;
    },
    async close() {
      if (closed) return;
      closed = true;
      if (exitedWith) return;
      child.stdin?.end();
      const kill = (sig: NodeJS.Signals) => {
        try {
          if (group && child.pid) process.kill(-child.pid, sig);
          else killTree(child.pid, sig);
        } catch {
          // Already gone.
        }
      };
      const soft = setTimeout(() => kill("SIGTERM"), 1000);
      const hard = setTimeout(() => kill("SIGKILL"), 3000);
      soft.unref();
      hard.unref();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 3500).unref())]);
      clearTimeout(soft);
      clearTimeout(hard);
    },
  };
}
