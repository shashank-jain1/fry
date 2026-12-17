/**
 * What the Fry view shows, built from ACP `session/update` notifications (Phase 7 §11). Pure:
 * no VS Code and no DOM, so it is tested in Node. The webview gets this object as it changes.
 */

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "diff"; path: string; oldText: string | null; newText: string }
  | { type: "terminal"; terminalId: string };

export type ChatItem =
  | { kind: "user"; id: number; text: string }
  | { kind: "agent"; id: number; text: string; thought: string }
  | { kind: "tool"; id: number; callId: string; title: string; toolKind: string; status: string; content: ToolContent[]; paths: string[] }
  | { kind: "notice"; id: number; level: "info" | "warning" | "error"; text: string };

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PendingPermission {
  /** Ours, for the answer from the webview. */
  id: number;
  callId: string;
  title: string;
  options: PermissionOption[];
}

export interface ChatState {
  /** "starting" until the agent answers, "ready", or "failed" with a notice saying why. */
  status: "starting" | "ready" | "failed";
  sessionId?: string;
  cwd: string;
  items: ChatItem[];
  plan: { content: string; status: string }[];
  mode?: string;
  modes: { id: string; name: string; description?: string }[];
  commands: { name: string; description: string }[];
  busy: boolean;
  permissions: PendingPermission[];
  agent?: string;
}

export function emptyState(cwd: string): ChatState {
  return { status: "starting", cwd, items: [], plan: [], modes: [], commands: [], busy: false, permissions: [] };
}

let nextId = 1;
export function newId(): number {
  return nextId++;
}

/** The ACP update shapes this view uses; others are ignored. */
export interface SessionUpdateLike {
  sessionUpdate: string;
  content?: unknown;
  toolCallId?: string;
  title?: string | null;
  kind?: string | null;
  status?: string | null;
  locations?: { path: string }[] | null;
  entries?: { content: string; status: string }[];
  currentModeId?: string;
  availableCommands?: { name: string; description: string }[];
}

function textOf(content: unknown): string {
  if (content && typeof content === "object" && (content as { type?: string }).type === "text") return String((content as { text?: unknown }).text ?? "");
  return "";
}

function toolContent(list: unknown): ToolContent[] {
  if (!Array.isArray(list)) return [];
  const out: ToolContent[] = [];
  for (const c of list as Record<string, unknown>[]) {
    if (c.type === "content") {
      const text = textOf(c.content);
      if (text) out.push({ type: "text", text });
    } else if (c.type === "diff" && typeof c.path === "string") {
      out.push({ type: "diff", path: c.path, oldText: typeof c.oldText === "string" ? c.oldText : null, newText: String(c.newText ?? "") });
    } else if (c.type === "terminal" && typeof c.terminalId === "string") out.push({ type: "terminal", terminalId: c.terminalId });
  }
  return out;
}

/** Apply one update. Returns the same state object, changed. */
export function applyUpdate(state: ChatState, u: SessionUpdateLike): ChatState {
  const last = state.items.at(-1);
  switch (u.sessionUpdate) {
    case "user_message_chunk": {
      const text = textOf(u.content);
      if (last?.kind === "user") last.text += text;
      else state.items.push({ kind: "user", id: newId(), text });
      break;
    }
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const text = textOf(u.content);
      if (!text) break;
      const thought = u.sessionUpdate === "agent_thought_chunk";
      // A reply continues until something else (a tool call, the user) comes between.
      const item = last?.kind === "agent" && !(thought && last.text) ? last : undefined;
      if (item) {
        if (thought) item.thought += text;
        else item.text += text;
      } else state.items.push({ kind: "agent", id: newId(), text: thought ? "" : text, thought: thought ? text : "" });
      break;
    }
    case "tool_call": {
      const callId = u.toolCallId ?? "";
      const existing = state.items.find((i): i is Extract<ChatItem, { kind: "tool" }> => i.kind === "tool" && i.callId === callId);
      const fields = {
        title: u.title ?? existing?.title ?? "",
        toolKind: u.kind ?? existing?.toolKind ?? "other",
        status: u.status ?? existing?.status ?? "pending",
        content: u.content !== undefined ? toolContent(u.content) : (existing?.content ?? []),
        paths: u.locations ? u.locations.map((l) => l.path) : (existing?.paths ?? []),
      };
      if (existing) Object.assign(existing, fields);
      else state.items.push({ kind: "tool", id: newId(), callId, ...fields });
      break;
    }
    case "tool_call_update": {
      const tool = state.items.find((i): i is Extract<ChatItem, { kind: "tool" }> => i.kind === "tool" && i.callId === u.toolCallId);
      if (!tool) {
        state.items.push({ kind: "tool", id: newId(), callId: u.toolCallId ?? "", title: u.title ?? "", toolKind: u.kind ?? "other", status: u.status ?? "pending", content: toolContent(u.content), paths: u.locations?.map((l) => l.path) ?? [] });
        break;
      }
      if (u.title) tool.title = u.title;
      if (u.kind) tool.toolKind = u.kind;
      if (u.status) tool.status = u.status;
      if (u.content !== undefined && u.content !== null) tool.content = toolContent(u.content);
      if (u.locations) tool.paths = u.locations.map((l) => l.path);
      break;
    }
    case "plan":
      state.plan = (u.entries ?? []).map((e) => ({ content: e.content, status: e.status }));
      break;
    case "current_mode_update":
      if (u.currentModeId) state.mode = u.currentModeId;
      break;
    case "available_commands_update":
      state.commands = (u.availableCommands ?? []).map((c) => ({ name: c.name, description: c.description }));
      break;
    default:
      break;
  }
  return state;
}

export function addNotice(state: ChatState, level: "info" | "warning" | "error", text: string): void {
  state.items.push({ kind: "notice", id: newId(), level, text });
}

/** Why a turn stopped, when it was not the usual end. */
export function stopText(reason: string): string | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "cancelled":
      return "Stopped.";
    case "max_tokens":
      return "The reply hit the model's output limit.";
    case "max_turn_requests":
      return "Fry stopped after the most steps one turn may take.";
    case "refusal":
      return "The model declined to continue.";
    default:
      return `The turn ended: ${reason}.`;
  }
}
