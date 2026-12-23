import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import { editedPaths, type LoggedEvent, type McpServerConfig, PERMISSION_MODES, type PermissionMode, type PermissionRequest, type QuestionAnswer, type QuestionRequest, type SessionEvent, type TodoItem, type TurnEndReason } from "@fry/core";
import { protectStdout, type WorkerHost, type WorkerSession } from "./worker.js";

/**
 * Fry as an ACP agent (phase 4 §6.1): an editor or another manager drives Fry sessions over
 * stdio. Fry still runs its own tools (it needs checkpoints); the client sees file changes
 * as tool-call diffs and answers Fry's permission prompts.
 */

const MODES: acp.SessionMode[] = [
  { id: "ask", name: "Ask", description: "Ask before edits and commands" },
  { id: "auto-edit", name: "Auto-edit", description: "Edit files in the project freely; ask before other commands" },
  { id: "auto", name: "Auto", description: "Like auto-edit, but a guardian model reviews other actions and asks only when unsure" },
  { id: "full", name: "Full access", description: "Run everything without asking (hard safety floors still apply)" },
  { id: "plan", name: "Plan", description: "Read-only: look around and plan, no changes" },
];

const PERMISSION_OPTIONS: acp.PermissionOption[] = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-session", name: "Always allow (this session)", kind: "allow_always" },
  { optionId: "deny", name: "Reject", kind: "reject_once" },
];

/** Tool output sent to the client is capped; the model saw all of it. */
const MAX_TOOL_TEXT = 8_000;
/** Files larger than this are not read whole for diffs; the compact diff is sent instead. */
const MAX_DIFF_FILE = 1_000_000;

interface ToolState {
  name: string;
  args: Record<string, unknown>;
  /** Full file text before an edit or write, for an exact diff. `null`: the file did not exist. */
  before?: { path: string; text: string | null }[];
  announced: boolean;
  running: boolean;
}

interface Entry {
  id: string;
  cwd: string;
  worker: WorkerSession;
  client: acp.AgentContext;
  /** Notifications go out in order, and before the prompt's response. */
  chain: Promise<void>;
  tools: Map<string, ToolState>;
  /** Permission requests waiting on the client, by call id; cancelled with the turn. */
  asking: Map<string, AbortController>;
  /** Set while the client is changing the mode, so the change is not echoed back. */
  settingMode: boolean;
  cancelled: boolean;
  /** What the current turn has said about how it ended. */
  turn?: { ended?: TurnEndReason; stopReason?: string; error?: string };
  unsubscribe: () => void;
}

export function createFryAcpAgent(host: WorkerHost): acp.AgentApp {
  return buildAgent(host).app;
}

function buildAgent(host: WorkerHost): { app: acp.AgentApp; closeAll(): Promise<void> } {
  const sessions = new Map<string, Entry>();
  const app = acp.agent({ name: "fry" });

  const get = (sessionId: string): Entry => {
    const entry = sessions.get(sessionId);
    if (!entry) throw acp.RequestError.sessionNotFound(sessionId);
    return entry;
  };

  const modeState = (mode: PermissionMode): acp.SessionModeState => ({ currentModeId: mode, availableModes: MODES });

  function attach(id: string, cwd: string, worker: WorkerSession, client: acp.AgentContext): Entry {
    const entry: Entry = {
      id,
      cwd,
      worker,
      client,
      chain: Promise.resolve(),
      tools: new Map(),
      asking: new Map(),
      settingMode: false,
      cancelled: false,
      unsubscribe: () => {},
    };
    entry.unsubscribe = worker.session.subscribe((event) => onEvent(entry, event));
    sessions.set(id, entry);
    return entry;
  }

  async function detach(entry: Entry): Promise<void> {
    sessions.delete(entry.id);
    entry.unsubscribe();
    for (const ac of entry.asking.values()) ac.abort();
    await entry.worker.dispose().catch(() => {});
  }

  app.onConnect((connection) => {
    void connection.closed.then(async () => {
      await Promise.all([...sessions.values()].map(detach));
    });
  });

  app.onRequest("initialize", () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      sessionCapabilities: { list: {} },
    },
    agentInfo: { name: "fry", title: "Fry", version: host.version },
    authMethods: [],
  }));

  app.onRequest("session/new", async ({ params, client }) => {
    const cwd = absoluteCwd(params.cwd);
    const worker = await openOrFail(() => host.open({ cwd, questions: true, mcpServers: mcpServersFromAcp(params.mcpServers) }));
    const entry = attach(worker.session.id, cwd, worker, client);
    return { sessionId: entry.id, modes: modeState(worker.session.mode) };
  });

  app.onRequest("session/load", async ({ params, client }) => {
    const cwd = absoluteCwd(params.cwd);
    const row = host.findSession(params.sessionId);
    if (!row) throw acp.RequestError.sessionNotFound(params.sessionId);
    const open = sessions.get(params.sessionId);
    if (open) await detach(open);
    const worker = await openOrFail(() => host.open({ cwd, questions: true, resumeId: row.id, mcpServers: mcpServersFromAcp(params.mcpServers) }));
    const entry = attach(params.sessionId, cwd, worker, client);
    replay(entry, worker.session.events());
    await entry.chain;
    return { modes: modeState(worker.session.mode) };
  });

  app.onRequest("session/list", ({ params }) => ({
    sessions: host.listSessions(params.cwd ?? undefined, 50).map((r) => ({
      sessionId: r.id,
      cwd: r.cwd,
      title: r.title,
      updatedAt: new Date(r.updatedAt).toISOString(),
    })),
  }));

  app.onRequest("session/set_mode", ({ params }) => {
    const entry = get(params.sessionId);
    if (!PERMISSION_MODES.includes(params.modeId as PermissionMode)) {
      throw acp.RequestError.invalidParams(undefined, `Unknown mode "${params.modeId}". Modes: ${PERMISSION_MODES.join(", ")}.`);
    }
    entry.settingMode = true;
    try {
      entry.worker.session.setMode(params.modeId as PermissionMode);
    } finally {
      entry.settingMode = false;
    }
    return {};
  });

  app.onRequest("session/prompt", async ({ params, signal }) => {
    const entry = get(params.sessionId);
    const text = promptText(params.prompt, entry.cwd);
    if (!text.trim()) return { stopReason: "end_turn" };
    // A prompt sent while a turn runs joins it (Fry delivers it at the next step) and ends with it.
    if (!entry.worker.session.busy || !entry.turn) {
      entry.cancelled = false;
      entry.turn = {};
    }
    const turn = entry.turn;
    const onAbort = () => cancel(entry);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await entry.worker.session.prompt(text);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    await entry.chain;
    if (entry.cancelled || turn.ended === "interrupted") return { stopReason: "cancelled" };
    switch (turn.ended) {
      case undefined:
        // No turn ran: a UserPromptSubmit hook refused the message.
        return { stopReason: "refusal" };
      case "error":
        throw acp.RequestError.internalError(undefined, turn.error ?? "The model request failed.");
      case "step-limit":
      case "budget":
        return { stopReason: "max_turn_requests" };
      case "hook":
        return { stopReason: "refusal" };
      default:
        return { stopReason: turn.stopReason === "length" ? "max_tokens" : "end_turn" };
    }
  });

  app.onNotification("session/cancel", ({ params }) => {
    const entry = sessions.get(params.sessionId);
    if (entry) cancel(entry);
  });

  function cancel(entry: Entry): void {
    entry.cancelled = true;
    for (const ac of entry.asking.values()) ac.abort();
    entry.worker.session.abort();
  }

  // ── Fry events → session/update ──────────────────────────────

  function send(entry: Entry, update: acp.SessionUpdate): void {
    entry.chain = entry.chain.then(() => entry.client.notify("session/update", { sessionId: entry.id, update }).catch(() => {}));
  }

  function onEvent(entry: Entry, event: SessionEvent): void {
    switch (event.type) {
      case "assistant.delta":
        send(entry, { sessionUpdate: event.kind === "text" ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text: event.text } });
        break;
      case "assistant.message":
        if (entry.turn) {
          entry.turn.stopReason = event.stopReason;
          if (event.error) entry.turn.error = event.error;
        }
        break;
      case "turn.ended":
        if (entry.turn) entry.turn.ended = event.reason;
        break;
      case "tool.started": {
        const state: ToolState = { name: event.call.name, args: event.call.args, announced: false, running: false };
        if (state.name === "write" || state.name === "edit") state.before = editedPaths(state.args).map((p) => filePath(entry.cwd, { path: p })!).map((path) => ({ path, text: readSmall(path) }));
        entry.tools.set(event.call.id, state);
        announce(entry, event.call.id, state);
        break;
      }
      case "tool.progress": {
        const state = entry.tools.get(event.callId);
        if (state && !state.running) {
          state.running = true;
          send(entry, { sessionUpdate: "tool_call_update", toolCallId: event.callId, status: "in_progress" });
        }
        break;
      }
      case "tool.result": {
        const state = entry.tools.get(event.callId) ?? { name: event.name, args: {}, announced: false, running: false };
        if (!state.announced) announce(entry, event.callId, state);
        entry.tools.delete(event.callId);
        send(entry, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.callId,
          status: event.isError ? "failed" : "completed",
          content: resultContent(entry.cwd, state, event),
          rawOutput: { content: clip(event.content), ...(event.details ? { details: event.details } : {}) },
        });
        const todos = event.name === "todo" ? event.details?.todos : undefined;
        if (Array.isArray(todos)) send(entry, planUpdate(todos as TodoItem[]));
        break;
      }
      case "permission.requested":
        void ask(entry, event.request);
        break;
      case "question.asked":
        void question(entry, event.request);
        break;
      case "question.closed":
        entry.asking.get(event.id)?.abort();
        break;
      case "assumption.made":
        send(entry, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n> Assumed: ${event.assumption.assumed}. ${event.assumption.question} Say so if you want something else.\n\n` } });
        break;
      case "permission.resolved":
        // Settled without the client (a mode change, a cancel): withdraw the question.
        entry.asking.get(event.callId)?.abort();
        break;
      case "mode.changed":
        if (!entry.settingMode) send(entry, { sessionUpdate: "current_mode_update", currentModeId: event.mode });
        break;
      case "notice":
        if (event.level !== "info") send(entry, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n> ${event.text}\n\n` } });
        break;
      case "hook.message":
        send(entry, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `[${event.event} hook] ${event.text}\n` } });
        break;
      default:
        break;
    }
  }

  function announce(entry: Entry, callId: string, state: ToolState): void {
    state.announced = true;
    const locations = toolLocations(entry.cwd, state);
    send(entry, {
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: toolTitle(state.name, state.args),
      kind: toolKind(state.name),
      status: "pending",
      ...(locations.length > 0 ? { locations } : {}),
      rawInput: state.args,
    });
  }

  /**
   * ACP has no way to ask a question, but every client can show a choice: the options go out as a
   * request for permission, whose answer is only ever read as an answer. No free text that way.
   */
  async function question(entry: Entry, request: QuestionRequest): Promise<void> {
    const ac = new AbortController();
    entry.asking.set(request.id, ac);
    const answers: QuestionAnswer[] = [];
    try {
      for (const [i, q] of request.questions.entries()) {
        const toolCallId = `question-${request.id}-${i}`;
        const title = `${request.from ? `${request.from} asks: ` : ""}${q.question}`;
        const about = [request.plan, q.why, ...q.options.flatMap((o) => (o.detail ? [`${o.label}: ${o.detail}`] : []))].filter(Boolean).join("\n\n");
        const content = about ? { content: [textContent(about)] } : {};
        send(entry, { sessionUpdate: "tool_call", toolCallId, title, kind: "think", status: "pending", ...content });
        await entry.chain;
        const response = await entry.client.request(
          "session/request_permission",
          {
            sessionId: entry.id,
            toolCall: { toolCallId, title, kind: "think", status: "pending", ...content },
            options: [...q.options.map((o, n): acp.PermissionOption => ({ optionId: String(n), name: o.label, kind: "allow_once" })), { optionId: "decide", name: request.plan ? "Not now" : request.from ? "No answer" : "You decide", kind: "reject_once" as const }],
          },
          { cancellationSignal: ac.signal },
        );
        const chosen = response.outcome.outcome === "selected" ? Number(response.outcome.optionId) : Number.NaN;
        answers.push(Number.isInteger(chosen) ? { choices: [chosen] } : {});
        send(entry, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
      }
    } catch {
      // Unanswered: it is left to the model, and a plan is not approved.
    } finally {
      entry.asking.delete(request.id);
    }
    if (!ac.signal.aborted) entry.worker.session.answer(request.id, answers);
  }

  async function ask(entry: Entry, request: PermissionRequest): Promise<void> {
    const state = entry.tools.get(request.callId);
    if (!state) {
      // A subagent's call: the client has not seen it yet.
      send(entry, { sessionUpdate: "tool_call", toolCallId: request.callId, title: request.title, kind: toolKind(request.tool), status: "pending" });
    }
    const ac = new AbortController();
    entry.asking.set(request.callId, ac);
    let decision: "allow-once" | "allow-session" | "deny" = "deny";
    try {
      await entry.chain;
      const locations = state ? toolLocations(entry.cwd, state) : [];
      const content = state ? proposedContent(entry.cwd, state, request) : request.detail ? [textContent(request.detail)] : [];
      const response = await entry.client.request(
        "session/request_permission",
        {
          sessionId: entry.id,
          toolCall: {
            toolCallId: request.callId,
            title: request.title,
            kind: toolKind(request.tool),
            status: "pending",
            ...(locations.length > 0 ? { locations } : {}),
            ...(content.length > 0 ? { content } : {}),
          },
          options: PERMISSION_OPTIONS,
        },
        { cancellationSignal: ac.signal },
      );
      if (response.outcome.outcome === "selected") {
        const id = response.outcome.optionId;
        decision = id === "allow-once" || id === "allow-session" ? id : "deny";
      }
    } catch {
      decision = "deny";
    } finally {
      entry.asking.delete(request.callId);
    }
    // After a cancel the session has already settled the request as interrupted.
    if (!ac.signal.aborted) entry.worker.session.respond(request.callId, { decision });
    if (decision !== "deny" && state && !state.running) {
      state.running = true;
      send(entry, { sessionUpdate: "tool_call_update", toolCallId: request.callId, status: "in_progress" });
    }
  }

  /** session/load: the log, as the updates a live client would have seen. */
  function replay(entry: Entry, events: readonly LoggedEvent[]): void {
    const tools = new Map<string, ToolState>();
    for (const e of events) {
      if (e.type === "user.message") {
        const text = visibleUserText(e.text);
        if (text) send(entry, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      } else if (e.type === "assistant.message") {
        for (const part of e.parts) {
          if (part.type === "text" && part.text) send(entry, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part.text } });
          else if (part.type === "thinking" && part.text) send(entry, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: part.text } });
          else if (part.type === "toolCall") {
            const state: ToolState = { name: part.name, args: part.args, announced: false, running: false };
            tools.set(part.id, state);
            announce(entry, part.id, state);
          }
        }
        if (e.error) send(entry, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n> ${e.error}\n\n` } });
      } else if (e.type === "tool.result") {
        const state = tools.get(e.callId) ?? { name: e.name, args: {}, announced: false, running: false };
        if (!state.announced) announce(entry, e.callId, state);
        send(entry, { sessionUpdate: "tool_call_update", toolCallId: e.callId, status: e.isError ? "failed" : "completed", content: resultContent(entry.cwd, state, e) });
        const todos = e.name === "todo" ? e.details?.todos : undefined;
        if (Array.isArray(todos)) send(entry, planUpdate(todos as TodoItem[]));
      }
    }
  }

  return { app, closeAll: async () => void (await Promise.all([...sessions.values()].map(detach))) };
}

/** Serve ACP on stdio until the client disconnects. stdout carries protocol messages only. */
export async function runAcpServer(host: WorkerHost, io: { stdin?: Readable; stdout?: Writable } = {}): Promise<number> {
  const guard = io.stdout ? undefined : protectStdout();
  const output = io.stdout ?? guard!.out;
  const input = io.stdin ?? process.stdin;
  try {
    const stream = acp.ndJsonStream(Writable.toWeb(output) as WritableStream<Uint8Array>, Readable.toWeb(input) as ReadableStream<Uint8Array>);
    const { app, closeAll } = buildAgent(host);
    const connection = app.connect(stream);
    await connection.closed;
    await closeAll();
    return 0;
  } finally {
    guard?.restore();
  }
}

// ── mapping helpers ─────────────────────────────────────────────

/** ACP's MCP server list, in Fry's config shape. */
export function mcpServersFromAcp(servers: readonly acp.McpServer[] | undefined): Record<string, McpServerConfig> | undefined {
  if (!servers || servers.length === 0) return undefined;
  const out: Record<string, McpServerConfig> = {};
  for (const s of servers) {
    if ("type" in s && (s.type === "http" || s.type === "sse")) {
      out[s.name] = { type: s.type, url: s.url, ...(s.headers.length > 0 ? { headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) } : {}) };
    } else if ("command" in s) {
      out[s.name] = { command: s.command, args: s.args, ...(s.env.length > 0 ? { env: Object.fromEntries(s.env.map((v) => [v.name, v.value])) } : {}) };
    }
  }
  return out;
}

/** A Fry tool's ACP kind, which picks the client's icon. */
export function toolKind(name: string): acp.ToolKind {
  switch (name) {
    case "read":
    case "skill":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "bash":
      return "execute";
    case "grep":
    case "glob":
    case "repo_map":
    case "session_search":
    case "mcp_search":
      return "search";
    case "web_fetch":
      return "fetch";
    case "todo":
      return "think";
    default:
      return "other";
  }
}

export function toolTitle(name: string, args: Record<string, unknown>): string {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const files = name === "edit" ? editedPaths(args) : [];
  const path = files.length > 1 ? `${files.length} files: ${files.join(", ")}` : (files[0] ?? str(args.path));
  switch (name) {
    case "bash":
      return firstLine(str(args.command)).slice(0, 120) || "Run a command";
    case "read":
      return path ? `Read ${path}` : "Read";
    case "write":
      return path ? `Write ${path}` : "Write";
    case "edit":
      return path ? `Edit ${path}` : "Edit";
    case "grep":
      return `Search for ${str(args.pattern)}${path ? ` in ${path}` : ""}`;
    case "glob":
      return `Find ${str(args.pattern)}${path ? ` in ${path}` : ""}`;
    case "todo":
      return "Update the plan";
    case "task":
      return `Agent: ${str(args.description) || str(args.agent) || "subtask"}`;
    case "web_fetch":
      return `Fetch ${str(args.url)}`;
    case "mcp_call":
      return `MCP ${str(args.server)}/${str(args.tool)}`;
    default:
      return name;
  }
}

function toolLocations(cwd: string, state: ToolState): acp.ToolCallLocation[] {
  if (state.name === "edit") return editedPaths(state.args).map((path) => ({ path: filePath(cwd, { path })! }));
  const path = filePath(cwd, state.args);
  if (!path) return [];
  const offset = state.name === "read" && typeof state.args.offset === "number" ? state.args.offset : undefined;
  return [{ path, ...(offset ? { line: offset } : {}) }];
}

function filePath(cwd: string, args: Record<string, unknown>): string | undefined {
  const p = args.path;
  if (typeof p !== "string" || !p) return undefined;
  const expanded = p.startsWith("~/") ? resolve(process.env.HOME ?? "/", p.slice(2)) : p;
  return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function readSmall(path: string): string | null {
  try {
    if (statSync(path).size > MAX_DIFF_FILE) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function textContent(text: string): acp.ToolCallContent {
  return { type: "content", content: { type: "text", text } };
}

/** What a finished call shows: a diff for edits and writes, else its output. */
function resultContent(cwd: string, state: ToolState, result: { content: string; details?: Record<string, unknown>; isError: boolean }): acp.ToolCallContent[] {
  if (!result.isError && (state.name === "write" || state.name === "edit")) {
    const each = Array.isArray(result.details?.files) ? (result.details.files as Record<string, unknown>[]) : [result.details];
    const diffs = editedPaths(state.args).flatMap((p, i): acp.ToolCallContent[] => {
      const path = filePath(cwd, { path: p })!;
      const before = state.before?.find((b) => b.path === path);
      const after = before ? readSmall(path) : null;
      if (before && after !== null && (before.text !== null || result.details?.created === true)) return before.text === after ? [] : [{ type: "diff", path, oldText: before.text, newText: after }];
      const fromHunks = diffFromDetails(each[i]);
      return fromHunks ? [{ type: "diff", path, ...fromHunks }] : [];
    });
    if (diffs.length > 0) return diffs;
  }
  if (state.name === "todo" && !result.isError) return [];
  return result.content ? [textContent(clip(result.content))] : [];
}

/** The change a permission prompt is about, as a diff when it can be worked out exactly. */
function proposedContent(cwd: string, state: ToolState, request: PermissionRequest): acp.ToolCallContent[] {
  const path = filePath(cwd, state.args);
  if (path && state.name === "write" && typeof state.args.content === "string") {
    return [{ type: "diff", path, oldText: readSmall(path), newText: state.args.content }];
  }
  if (path && state.name === "edit" && typeof state.args.old_string === "string" && typeof state.args.new_string === "string") {
    const old = readSmall(path);
    if (old !== null && old.includes(state.args.old_string)) {
      const updated = state.args.replace_all === true ? old.split(state.args.old_string).join(state.args.new_string) : old.replace(state.args.old_string, () => state.args.new_string as string);
      return [{ type: "diff", path, oldText: old, newText: updated }];
    }
  }
  return request.detail ? [textContent(request.detail)] : [];
}

/** Rebuild old and new text of the changed regions from the compact diff in a result's details. */
function diffFromDetails(details: Record<string, unknown> | undefined): { oldText: string | null; newText: string } | undefined {
  const diff = details?.diff as { hunks?: { kind: string; text: string }[][] } | undefined;
  if (!diff?.hunks || diff.hunks.length === 0) return undefined;
  const oldParts: string[] = [];
  const newParts: string[] = [];
  for (const hunk of diff.hunks) {
    oldParts.push(hunk.filter((l) => l.kind !== "add").map((l) => l.text).join("\n"));
    newParts.push(hunk.filter((l) => l.kind !== "del").map((l) => l.text).join("\n"));
  }
  const created = details?.created === true;
  return { oldText: created ? null : oldParts.join("\n⋮\n"), newText: newParts.join("\n⋮\n") };
}

function planUpdate(todos: TodoItem[]): acp.SessionUpdate {
  return { sessionUpdate: "plan", entries: todos.map((t) => ({ content: t.content, status: t.status, priority: "medium" })) };
}

/** A prompt's content blocks as one Fry message. Embedded files become attachments, as in the TUI. */
export function promptText(blocks: readonly acp.ContentBlock[], cwd: string): string {
  let text = "";
  const attachments: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        text += block.text;
        break;
      case "resource_link":
        text += `@${shownPath(block.uri, cwd)}`;
        break;
      case "resource": {
        const r = block.resource;
        if ("text" in r) attachments.push(`<file path="${shownPath(r.uri, cwd).replace(/"/g, "&quot;")}">\n${r.text.replace(/\n$/, "")}\n</file>`);
        else text += `@${shownPath(r.uri, cwd)}`;
        break;
      }
      default:
        text += `[${block.type} omitted: Fry takes text only over ACP]`;
        break;
    }
  }
  return attachments.length > 0 ? `${text}\n\n${attachments.join("\n\n")}` : text;
}

function shownPath(uri: string, cwd: string): string {
  let path = uri;
  if (uri.startsWith("file://")) {
    try {
      path = fileURLToPath(uri);
    } catch {
      return uri;
    }
  }
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

/** A user message without the hook text Fry adds for the model. */
function visibleUserText(text: string): string {
  if (/^<hook-feedback[\s>]/.test(text)) return "";
  return text.replace(/\n\n<hook-context>[\s\S]*<\/hook-context>$/, "");
}

function absoluteCwd(cwd: string): string {
  if (!isAbsolute(cwd)) throw acp.RequestError.invalidParams(undefined, `cwd must be an absolute path, not "${cwd}".`);
  return resolve(cwd);
}

async function openOrFail(open: () => Promise<WorkerSession>): Promise<WorkerSession> {
  try {
    return await open();
  } catch (error) {
    throw acp.RequestError.internalError(undefined, error instanceof Error ? error.message : String(error));
  }
}

function clip(text: string): string {
  return text.length > MAX_TOOL_TEXT ? `${text.slice(0, MAX_TOOL_TEXT)}\n… ${text.length - MAX_TOOL_TEXT} more characters` : text;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? "";
}
