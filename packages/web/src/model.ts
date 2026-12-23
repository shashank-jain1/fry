import type { AgentToolState, Assumption, HelperView, LoggedEvent, PermissionRequest, QuestionRequest, TransientEvent, TurnProof } from "@fry/core";

/**
 * The transcript as the browser draws it (Phase 7 §5.2), built from the same events the TUI
 * draws from. Pure: events in, items out. Each change marks the items it touched, so the view
 * redraws only those.
 */

export interface Todo {
  content: string;
  status: string;
  activeForm?: string;
}

/** What the server sends as `state` (packages/cli/src/serve/live.ts). */
export interface SessionState {
  /** Fry Live's status line, when this session has live control. */
  live?: string;
  sessionId: string;
  cwd: string;
  title?: string;
  writable: boolean;
  holder?: { pid: number; host: string };
  busy: boolean;
  shellRunning: boolean;
  queued: readonly string[];
  waiting?: readonly { id: string; text: string; steer: boolean }[];
  questions?: readonly QuestionRequest[];
  assumptions?: readonly Assumption[];
  approvals: readonly PermissionRequest[];
  todos: readonly Todo[];
  helpers?: readonly HelperItem[];
  mode: string;
  model: string;
  modelName: string;
  contextWindow: number;
  reasoning: boolean;
  effort?: string;
  budget?: { usd?: number; tokens?: number };
  allowed: readonly string[];
  stats: { turns: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number; contextTokens: number; cacheHitRate: number };
  sandbox: boolean;
  agentModel?: string;
  streaming?: { text: string; thinking: string; model: string };
  running: Record<string, string>;
  agentTools: AgentToolState[];
  working?: string;
  run?: { id: string; name: string };
  runApprovals?: (PermissionRequest & { runId: string; runName: string })[];
}

export interface Decision {
  decision: "allow" | "deny";
  by: string;
  rule?: string;
  feedback?: string;
}

export interface Review {
  decision: "allow" | "deny" | "ask";
  reason: string;
  risk: string;
  model: string;
  skipped?: string;
  error?: string;
}

/** Where an item sits in the log (the seq when it was made), and the rewind hiding it, if any. */
interface Placed {
  at?: number;
  hiddenBy?: number;
}

export type Item = Placed & (
  | { kind: "user"; key: string; text: string; ts: number; seq: number }
  | {
      kind: "assistant";
      key: string;
      text: string;
      thinking: string;
      model: string;
      streaming: boolean;
      error?: string;
      durationMs?: number;
      thinkingMs?: number;
      cost?: number;
    }
  | {
      kind: "tool";
      key: string;
      callId: string;
      name: string;
      args: Record<string, unknown>;
      status: "writing" | "waiting" | "running" | "done" | "error";
      output: string;
      result?: { content: string; details?: Record<string, unknown>; isError: boolean; durationMs: number };
      decision?: Decision;
      review?: Review;
      asking?: boolean;
    }
  | { kind: "agent-tool"; key: string; tool: AgentToolState }
  | { kind: "shell"; key: string; command: string; output: string; exitCode?: number | null; running: boolean }
  | { kind: "notice"; key: string; level: "info" | "warning" | "error" | "success"; text: string; source?: string }
  | { kind: "workflow"; key: string; runId: string; name: string; status: string; output: string; error?: string; cost: number }
  | { kind: "marker"; key: string; text: string }
  | { kind: "proof"; key: string; tone: "good" | "warn" | "bad" | "plain"; text: string; detail: string }
);

/** Why work went back to the model; the terminal's wording is in core's proof.ts, which a browser cannot load. */
const RETURNED = { proof: "Not checked yet, so Fry sent it back", problems: "New problems, so Fry sent it back", review: "A second look found problems", stuck: "Going in circles; Fry said so" };

function proofDetail(proof: TurnProof): string {
  const files = proof.files.map((f) => `${f.status === "added" ? "A" : f.status === "deleted" ? "D" : "M"} ${f.path}  +${f.added} −${f.removed}`);
  const checks = proof.checks.map((c) => `${c.ok === undefined ? "?" : c.ok ? "✓" : "✗"} ${c.command}${c.stale ? "  — before the last change" : ""}`);
  return [...files, "", ...(checks.length > 0 ? checks : ["No checks ran."])].join("\n");
}

/** The subagents this session started, for the right-hand panel. */
/** A helper of the session; `now`: what it does, in the server's words. */
export type HelperItem = HelperView & { now?: string };

export interface SubagentNode {
  callId: string;
  /** Its name for /helpers, when it is one of Phase 14's. */
  id?: string;
  /** Buttons that make sense now. */
  can?: ("stop" | "take" | "go" | "drop" | "send")[];
  agent: string;
  description: string;
  status: "running" | "waiting" | "done" | "error";
  childId?: string;
  progress?: string;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export class TranscriptModel {
  readonly items: Item[] = [];
  private readonly byKey = new Map<string, Item>();
  /** Helpers as the log tells of them, for sessions that are only watched. */
  private readonly helpers = new Map<string, HelperItem>();
  /** Keys of items changed since the last `takeChanges`; "*" means redraw everything. */
  private changed = new Set<string>();
  private streamingKey: string | undefined;
  private shellKey: string | undefined;
  private seqCounter = 0;
  lastSeq = 0;
  sessionId = "";

  reset(sessionId: string): void {
    this.items.length = 0;
    this.byKey.clear();
    this.changed = new Set(["*"]);
    this.streamingKey = undefined;
    this.shellKey = undefined;
    this.lastSeq = 0;
    this.sessionId = sessionId;
  }

  takeChanges(): Set<string> {
    const c = this.changed;
    this.changed = new Set();
    return c;
  }

  private add(item: Item, after?: string): Item {
    item.at = this.lastSeq;
    this.byKey.set(item.key, item);
    if (after) {
      const at = this.items.findIndex((i) => i.key === after);
      // After the anchor and any tool cards already placed after it.
      let pos = at + 1;
      while (at >= 0 && pos < this.items.length && this.items[pos]!.kind === "tool") pos++;
      if (at >= 0) {
        this.items.splice(pos, 0, item);
        this.changed.add("*");
        return item;
      }
    }
    this.items.push(item);
    this.changed.add(item.key);
    return item;
  }

  private touch(item: Item): void {
    this.changed.add(item.key);
  }

  get(key: string): Item | undefined {
    return this.byKey.get(key);
  }

  tool(callId: string): Extract<Item, { kind: "tool" }> | undefined {
    const item = this.byKey.get(`tool:${callId}`);
    return item?.kind === "tool" ? item : undefined;
  }

  private ensureTool(callId: string, name: string, args: Record<string, unknown>, after?: string): Extract<Item, { kind: "tool" }> {
    const existing = this.tool(callId);
    if (existing) {
      if (name && !existing.name) existing.name = name;
      if (Object.keys(args).length > 0) existing.args = args;
      this.touch(existing);
      return existing;
    }
    return this.add({ kind: "tool", key: `tool:${callId}`, callId, name, args, status: "running", output: "" }, after) as Extract<Item, { kind: "tool" }>;
  }

  private notice(level: Extract<Item, { kind: "notice" }>["level"], text: string, source?: string): void {
    this.add({ kind: "notice", key: `n:${++this.seqCounter}`, level, text, ...(source ? { source } : {}) });
  }

  /** A logged event, from history or live. */
  applyLogged(e: LoggedEvent): void {
    if (e.seq <= this.lastSeq && this.lastSeq > 0) return;
    this.lastSeq = e.seq;
    switch (e.type) {
      case "user.message":
        // Fry's own words, after the lines that say what ended.
        if (/^\[(Helpers? t\d+.* finished\. What came back is above\.|Something you started has news\. It is above\.)\]$/.test(e.text)) break;
        this.add({ kind: "user", key: `u:${e.seq}`, text: e.text, ts: e.ts, seq: e.seq });
        break;
      case "assistant.message": {
        const text = e.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
        const thinking = e.parts.filter((p) => p.type === "thinking").map((p) => (p as { text: string }).text).join("");
        let item = this.streamingKey ? this.byKey.get(this.streamingKey) : undefined;
        const fields = { text, thinking, model: e.model, streaming: false, durationMs: e.durationMs, cost: e.usage.cost, ...(e.thinkingMs ? { thinkingMs: e.thinkingMs } : {}), ...(e.error ? { error: e.error } : {}) };
        if (item?.kind === "assistant") {
          Object.assign(item, fields);
          this.touch(item);
        } else if (text || thinking || e.error) item = this.add({ kind: "assistant", key: `a:${e.seq}`, ...fields });
        const anchor = item?.key ?? this.streamingKey;
        this.streamingKey = undefined;
        for (const p of e.parts) if (p.type === "toolCall") this.ensureTool(p.id, p.name, p.args, anchor);
        break;
      }
      case "tool.result": {
        const t = this.ensureTool(e.callId, e.name, {});
        t.result = { content: e.content, ...(e.details ? { details: e.details } : {}), isError: e.isError, durationMs: e.durationMs };
        t.status = e.isError ? "error" : "done";
        t.asking = false;
        break;
      }
      case "permission.decided": {
        const t = this.ensureTool(e.callId, e.name, {});
        t.decision = { decision: e.decision, by: e.by, ...(e.rule ? { rule: e.rule } : {}), ...(e.feedback ? { feedback: e.feedback } : {}) };
        t.asking = false;
        if (e.decision === "deny") t.status = "error";
        break;
      }
      case "permission.reviewed": {
        const t = this.ensureTool(e.callId, e.name, {});
        t.review = { decision: e.decision, reason: e.reason, risk: e.risk, model: e.model, ...(e.skipped ? { skipped: e.skipped } : {}), ...(e.error ? { error: e.error } : {}) };
        break;
      }
      case "agent.tool": {
        const { type: _t, sessionId: _s, seq: _q, ts: _ts, ...tool } = e;
        const key = `agent:${e.callId}`;
        const item = this.byKey.get(key);
        if (item?.kind === "agent-tool") {
          item.tool = tool;
          this.touch(item);
        } else this.add({ kind: "agent-tool", key, tool });
        break;
      }
      case "user.shell": {
        const live = this.shellKey ? this.byKey.get(this.shellKey) : undefined;
        if (live?.kind === "shell") {
          live.output = e.output;
          live.exitCode = e.exitCode;
          live.running = false;
          this.touch(live);
        } else this.add({ kind: "shell", key: `sh:${e.seq}`, command: e.command, output: e.output, exitCode: e.exitCode, running: false });
        this.shellKey = undefined;
        break;
      }
      case "notice":
        this.notice(e.level, e.text);
        break;
      case "hook.message":
        this.notice("info", e.text, `hook ${e.event}`);
        break;
      case "model.changed":
        this.add({ kind: "marker", key: `m:${e.seq}`, text: `Model: ${e.model}${e.compacted ? " (the conversation was summarised first)" : ""}` });
        break;
      case "model.fallback":
        this.notice("warning", `${e.from} failed (${e.reason}); continued with ${e.to}.`);
        break;
      case "mode.changed":
        this.add({ kind: "marker", key: `mode:${e.seq}`, text: `Mode: ${e.mode}` });
        break;
      case "context.compacted":
        this.add({ kind: "marker", key: `c:${e.seq}`, text: "Older messages were summarised to make room." });
        break;
      case "session.handoff":
        this.add({ kind: "marker", key: `h:${e.seq}`, text: `Continued in a new session (${e.childId}).` });
        break;
      case "context.handoff":
        this.add({ kind: "marker", key: `hf:${e.seq}`, text: `Continued from ${e.parentId}, with a brief of it.` });
        break;
      case "workflow.result":
        this.add({ kind: "workflow", key: `wf:${e.runId}`, runId: e.runId, name: e.name, status: e.status, output: e.output, cost: e.cost, ...(e.error ? { error: e.error } : {}) });
        break;
      case "helper.started":
        this.helpers.set(e.id, { id: e.id, agent: e.agent, description: e.description, status: "waiting", startedAt: e.ts, cost: 0 });
        break;
      case "helper.working": {
        const h = this.helpers.get(e.id);
        if (h) this.helpers.set(e.id, { ...h, status: "running", childId: e.childId, model: e.model });
        break;
      }
      case "helper.ended": {
        const h = this.helpers.get(e.id);
        if (h) this.helpers.set(e.id, { ...h, status: e.end.status, endedAt: e.ts, cost: e.usage.cost, end: e.end });
        if (e.waited) break;
        const files = e.end.changes?.length ?? 0;
        const said = { done: "is done", partly: "did a part", failed: "failed", stopped: "was stopped" }[e.end.status];
        const work = files === 0 ? "" : ` · ${files} file${files === 1 ? "" : "s"} ${e.end.inFolder ? "brought in" : "not brought in"}`;
        this.add({ kind: "marker", key: `he:${e.seq}`, text: `${e.id} (${e.description}) ${said}${work}${e.end.why ? ` · ${e.end.why.split("\n")[0]}` : ""}` });
        break;
      }
      case "helper.note":
        this.add({ kind: "marker", key: `hn:${e.seq}`, text: e.text });
        break;
      case "helper.dropped":
      case "helper.moved":
        this.helpers.delete(e.id);
        break;
      case "work.returned":
        this.add({ kind: "marker", key: `wr:${e.seq}`, text: RETURNED[e.reason] });
        break;
      case "check.report":
        this.add({ kind: "marker", key: `cr:${e.seq}`, text: e.text.split("\n")[0]! });
        break;
      case "turn.proof":
        if (e.line) this.add({ kind: "proof", key: `pr:${e.seq}`, ...e.line, detail: proofDetail(e.proof) });
        break;
      case "turn.ended":
        if (e.reason !== "done" && e.reason !== "interrupted") this.notice("warning", turnEndText(e.reason));
        if (e.reason === "interrupted") this.add({ kind: "marker", key: `i:${e.seq}`, text: "Interrupted." });
        this.finishStreaming();
        break;
      case "task.verified":
        this.notice(e.passed ? "success" : "warning", `Task ${e.task} ${e.passed ? "passed its checks" : "failed its checks"}.`);
        break;
      case "conversation.rewound":
        if (e.conversation) {
          for (const i of this.items) {
            if (i.hiddenBy === undefined && (i.at ?? 0) > e.toSeq && (i.at ?? 0) < e.seq) {
              i.hiddenBy = e.seq;
              this.touch(i);
            }
          }
          this.changed.add("*");
        }
        break;
      case "conversation.restored":
        for (const i of this.items) {
          if (i.hiddenBy === e.rewindSeq) {
            delete i.hiddenBy;
            this.touch(i);
          }
        }
        this.changed.add("*");
        break;
      case "task.merged":
        this.notice("success", `Task ${e.task} merged (${e.branch}).`);
        break;
      default:
        break;
    }
  }

  private finishStreaming(): void {
    const item = this.streamingKey ? this.byKey.get(this.streamingKey) : undefined;
    if (item?.kind === "assistant") {
      item.streaming = false;
      this.touch(item);
    }
    this.streamingKey = undefined;
    for (const i of this.items) {
      if (i.kind === "tool" && (i.status === "running" || i.status === "writing" || i.status === "waiting") && !i.result) {
        i.status = "error";
        i.asking = false;
        this.touch(i);
      }
    }
  }

  /** A live (unlogged) event. */
  applyLive(e: TransientEvent): void {
    switch (e.type) {
      case "assistant.started": {
        const key = `s:${++this.seqCounter}`;
        this.add({ kind: "assistant", key, text: "", thinking: "", model: e.model, streaming: true });
        this.streamingKey = key;
        break;
      }
      case "tool.pending":
        this.ensureTool(e.callId, e.name, {}).status = "writing";
        break;
      case "tool.started": {
        const t = this.ensureTool(e.call.id, e.call.name, e.call.args, this.streamingKey);
        if (t.status === "writing") t.status = "running";
        break;
      }
      case "tool.progress": {
        const t = this.tool(e.callId);
        if (!t) break;
        t.output = (t.output + e.text).slice(-32_768);
        this.touch(t);
        break;
      }
      case "permission.requested": {
        const t = this.tool(e.request.callId);
        if (t) {
          t.asking = true;
          t.status = "waiting";
          this.touch(t);
        }
        break;
      }
      case "permission.resolved": {
        const t = this.tool(e.callId);
        if (t) {
          t.asking = false;
          if (t.status === "waiting") t.status = "running";
          this.touch(t);
        }
        break;
      }
      case "shell.started": {
        const key = `shl:${++this.seqCounter}`;
        this.add({ kind: "shell", key, command: e.command, output: "", running: true });
        this.shellKey = key;
        break;
      }
      case "shell.progress": {
        const item = this.shellKey ? this.byKey.get(this.shellKey) : undefined;
        if (item?.kind === "shell") {
          item.output = (item.output + e.text).slice(-32_768);
          this.touch(item);
        }
        break;
      }
      case "agent.tool.progress": {
        const key = `agent:${e.tool.callId}`;
        const item = this.byKey.get(key);
        if (item?.kind === "agent-tool") {
          item.tool = e.tool;
          this.touch(item);
        } else this.add({ kind: "agent-tool", key, tool: e.tool });
        break;
      }
      case "budget.warning":
        this.notice("warning", e.detail);
        break;
      case "turn.idle":
        this.finishStreaming();
        break;
      default:
        break;
    }
  }

  /** Streamed text, batched by the server. */
  applyDelta(kind: "text" | "thinking", text: string): void {
    let item = this.streamingKey ? this.byKey.get(this.streamingKey) : undefined;
    if (item?.kind !== "assistant") {
      const key = `s:${++this.seqCounter}`;
      item = this.add({ kind: "assistant", key, text: "", thinking: "", model: "", streaming: true });
      this.streamingKey = key;
    }
    if (item.kind !== "assistant") return;
    item[kind] += text;
    this.touch(item);
  }

  /**
   * A browser that attached mid-reply: the snapshot carries what was streamed so far, and the
   * output of tools still running.
   */
  applySnapshot(state: SessionState): void {
    if (state.streaming && !this.streamingKey) {
      const key = `s:${++this.seqCounter}`;
      this.add({ kind: "assistant", key, text: state.streaming.text, thinking: state.streaming.thinking, model: state.streaming.model, streaming: true });
      this.streamingKey = key;
    }
    for (const [callId, output] of Object.entries(state.running)) {
      const t = this.tool(callId);
      if (t && !t.result && output.length > t.output.length) {
        t.output = output;
        this.touch(t);
      }
    }
    for (const tool of state.agentTools) {
      const key = `agent:${tool.callId}`;
      const item = this.byKey.get(key);
      if (item?.kind === "agent-tool") {
        item.tool = tool;
        this.touch(item);
      } else this.add({ kind: "agent-tool", key, tool });
    }
    const asking = new Set(state.approvals.map((a) => a.callId));
    for (const item of this.items) {
      if (item.kind !== "tool") continue;
      const now = asking.has(item.callId);
      if (item.asking !== now && !item.result) {
        item.asking = now;
        if (now) item.status = "waiting";
        this.touch(item);
      }
    }
  }

  /** Subagents for the right panel: the session's own list when it is live, else what the log says. */
  subagents(live?: readonly HelperItem[]): SubagentNode[] {
    const out: SubagentNode[] = (live ?? [...this.helpers.values()]).map(helperNode);
    const known = new Set(out.map((n) => n.id));
    for (const i of this.items) {
      if (i.kind !== "tool" || i.name !== "task") continue;
      const details = i.result?.details ?? {};
      if (known.has(str(details.helper)) || (!i.result && live?.some((v) => !v.endedAt && v.description === str(i.args.description)))) continue;
      const lines = i.output.trim().split("\n");
      out.push({
        callId: i.callId,
        agent: str(i.args.agent) || str(details.agent) || "explore",
        description: str(i.args.description) || str(i.args.prompt).slice(0, 80),
        status: i.result ? (i.result.isError ? "error" : "done") : "running",
        ...(str(details.childId) ? { childId: str(details.childId) } : {}),
        ...(lines.at(-1) ? { progress: lines.at(-1)! } : {}),
      });
    }
    return out;
  }
}

/** A helper as the right panel shows it. */
export function helperNode(h: HelperItem): SubagentNode {
  const active = h.status === "running" || h.status === "waiting" || h.status === "checking";
  const files = h.end?.changes?.length ?? 0;
  const ended = files > 0 ? `${files} file${files === 1 ? "" : "s"} ${h.end?.inFolder ? "brought in" : "not brought in"}` : h.status;
  return {
    callId: h.id,
    id: h.id,
    agent: `${h.id} ${h.agent}`,
    description: h.description,
    status: h.asking || h.stuck || h.status === "waiting" || h.status === "unfinished" || h.status === "partly" || (h.status === "done" && h.end?.kept) ? "waiting" : active ? "running" : h.status === "done" ? "done" : "error",
    ...(h.childId ? { childId: h.childId } : {}),
    progress: [h.now ?? ended, h.endedAt ? formatDuration(h.endedAt - h.startedAt) : "", h.cost > 0 ? formatCost(h.cost) : ""].filter(Boolean).join(" · "),
    can: active ? ["send", "stop"] : h.status === "unfinished" ? ["go", "drop"] : h.end?.kept ? ["take", "send", "drop"] : [],
  };
}

export function turnEndText(reason: string): string {
  switch (reason) {
    case "step-limit":
      return "Stopped: the turn reached its step limit. Send a message to continue.";
    case "budget":
      return "Stopped: the budget is used up. /budget shows or raises it.";
    case "repeated":
      return "Stopped: the same tool call kept repeating.";
    case "hook":
      return "Stopped by a hook.";
    case "error":
      return "The turn ended with an error.";
    default:
      return `The turn ended (${reason}).`;
  }
}

/** One line describing a tool call, as the TUI's cards do. */
export function toolTitle(name: string, args: Record<string, unknown>): string {
  const s = (k: string) => str(args[k]);
  switch (name) {
    case "bash":
      return s("command");
    case "edit":
      if (Array.isArray(args.changes)) {
        const files = [...new Set(args.changes.map((c) => str((c as { path?: unknown } | null)?.path) || s("path")).filter(Boolean))];
        return files.length > 1 ? `${files.length} files: ${files.join(", ")}` : (files[0] ?? "");
      }
      return s("path") || s("file_path");
    case "read":
    case "write":
      return s("path") || s("file_path");
    case "grep":
      return `${s("pattern")}${s("path") ? ` in ${s("path")}` : ""}`;
    case "glob":
      return s("pattern");
    case "ls":
      return s("path") || ".";
    case "web_fetch":
    case "fetch":
      return s("url");
    case "task":
      return `${s("agent") || "explore"}: ${s("description") || s("prompt").slice(0, 80)}`;
    case "todo":
      return "update the task list";
    default: {
      const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
      return first ? first.slice(0, 120) : "";
    }
  }
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}
