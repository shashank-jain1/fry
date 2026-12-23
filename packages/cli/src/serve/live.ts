import type { ServerResponse } from "node:http";
import {
  type AgentToolState,
  type BudgetLimits,
  type CommandInfo,
  type EventLog,
  type LeaseHolder,
  type LoggedEvent,
  type MemoryStore,
  modelRef,
  type Assumption,
  type PermissionRequest,
  type QuestionRequest,
  type Session,
  type SessionEvent,
  type SkillInfo,
  helperNow,
  type HelperView,
} from "@fry/core";
import { typedText, type WorkflowLauncher } from "@fry/tui";
import type { DelegateLauncher } from "../delegate.js";
import type { WorkflowContext } from "../workflows.js";

/** A session the GUI can drive, with what its folder adds (Phase 7 §2.1). */
export interface GuiSessionHandle {
  session: Session;
  cwd: string;
  commands: readonly CommandInfo[];
  skills: readonly SkillInfo[];
  extensionsReport?(): string;
  workflows?: WorkflowLauncher;
  delegate?: DelegateLauncher;
  /** For the board and the workflows view. */
  workflowContext?: WorkflowContext;
  memory?: MemoryStore;
  /** Close the session and what was opened for it. Absent: the host owns it (the TUI's /remote). */
  dispose?(): Promise<void>;
}

/** What a browser needs besides the log to draw a session as it is now (§2.2 step 2). */
export interface SessionState {
  sessionId: string;
  cwd: string;
  title?: string;
  /** False for a follower: the session is open in another Fry. */
  writable: boolean;
  /** Who holds the session, for a follower. */
  holder?: { pid: number; host: string };
  busy: boolean;
  shellRunning: boolean;
  queued: readonly string[];
  /** The same messages with their ids, as typed. `steer`: the model gets it at its next step, not after this turn. */
  waiting?: readonly { id: string; text: string; steer: boolean }[];
  /** Questions of the model or an MCP server, waiting for an answer. */
  questions?: readonly QuestionRequest[];
  /** What the model went ahead with, that the user can object to. */
  assumptions?: readonly Assumption[];
  approvals: readonly PermissionRequest[];
  todos: readonly { content: string; status: string; activeForm?: string }[];
  /** Helpers of this session, those at work and those that ended (Phase 14). */
  helpers?: readonly (HelperView & { now: string })[];
  mode: string;
  model: string;
  modelName: string;
  contextWindow: number;
  reasoning: boolean;
  effort?: string;
  budget?: BudgetLimits;
  allowed: readonly string[];
  stats: { turns: number; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number; contextTokens: number; cacheHitRate: number };
  sandbox: boolean;
  /** The model an agent backend reports using. */
  agentModel?: string;
  /** Text and thinking streamed so far in the reply being written, which the log does not have yet. */
  streaming?: { text: string; thinking: string; model: string };
  /** Live output of tools still running, and agent tool cards being updated. */
  running: Record<string, string>;
  agentTools: AgentToolState[];
  /** A context operation in progress ("compacting", "handing off"). */
  working?: string;
  /** A workflow run this session started that is still going, and its approvals. */
  run?: { id: string; name: string };
  /** Fry Live's status line, when this session has live control (Phase 8 §14.5). */
  live?: string;
  runApprovals?: (PermissionRequest & { runId: string; runName: string })[];
}

/** One browser connection: a Server-Sent Events stream. */
export class SseClient {
  private closed = false;
  constructor(readonly res: ServerResponse) {
    res.on("close", () => {
      this.closed = true;
    });
  }

  get open(): boolean {
    return !this.closed && !this.res.writableEnded;
  }

  send(event: string, data: unknown, id?: number): void {
    if (!this.open) return;
    const lines = [`event: ${event}`];
    if (id !== undefined) lines.push(`id: ${id}`);
    lines.push(`data: ${JSON.stringify(data)}`);
    this.res.write(`${lines.join("\n")}\n\n`);
  }

  comment(text: string): void {
    if (this.open) this.res.write(`: ${text}\n\n`);
  }

  end(): void {
    if (this.open) this.res.end();
    this.closed = true;
  }
}

/** Output kept per running tool for a browser that attaches mid-command. */
const RUNNING_TAIL = 16_384;
/** Deltas within this window go out as one event. */
const DELTA_MS = 30;
/** State updates within this window go out as one event. */
const STATE_MS = 60;

/** Something a browser can attach to: a live session, or a follower of one open elsewhere. */
export interface Attachable {
  readonly key: string;
  readonly clients: Set<SseClient>;
  attach(client: SseClient, after: number): void;
  currentId(): string;
  state(): SessionState;
  close(): Promise<void>;
}

/**
 * A session open in this process, shared by every browser attached to it. It keeps what the
 * log does not: the reply being streamed, the output of running tools, the agent's model.
 */
export class LiveSession implements Attachable {
  readonly clients = new Set<SseClient>();
  readonly key: string;
  /** Every id this session has had (a handoff changes it). */
  readonly ids = new Set<string>();
  private streaming: { text: string; thinking: string; model: string } | undefined;
  private readonly running = new Map<string, string>();
  private readonly agentTools = new Map<string, AgentToolState>();
  private agentModel: string | undefined;
  private working: string | undefined;
  private deltas: { kind: "text" | "thinking"; text: string }[] = [];
  private deltaTimer: ReturnType<typeof setTimeout> | undefined;
  private stateTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private closing = false;
  /** When the last browser left; the server closes idle sessions some time after. */
  lastDetached = Date.now();
  /** State the server adds: workflow runs started from this session. */
  extraState?: () => Partial<SessionState>;

  constructor(
    readonly handle: GuiSessionHandle,
    private readonly log: EventLog,
  ) {
    this.key = handle.session.id;
    this.ids.add(handle.session.id);
    this.unsubscribe = handle.session.subscribe((e) => this.onEvent(e));
  }

  get session(): Session {
    return this.handle.session;
  }

  currentId(): string {
    return this.session.id;
  }

  private broadcast(event: string, data: unknown, id?: number): void {
    for (const c of this.clients) {
      if (c.open) c.send(event, data, id);
      else this.detach(c);
    }
  }

  private detach(client: SseClient): void {
    if (this.clients.delete(client) && this.clients.size === 0) this.lastDetached = Date.now();
  }

  attach(client: SseClient, after: number): void {
    this.clients.add(client);
    client.res.on("close", () => this.detach(client));
    // Deltas not yet sent are in `streaming` already, so the snapshot covers them.
    for (const e of this.log.eventsAfter(this.session.id, after)) client.send("logged", e, e.seq);
    client.send("state", this.state());
  }

  private onEvent(e: SessionEvent): void {
    if (e.type === "assistant.delta") {
      if (this.streaming) this.streaming[e.kind] += e.text;
      const last = this.deltas.at(-1);
      if (last && last.kind === e.kind) last.text += e.text;
      else this.deltas.push({ kind: e.kind, text: e.text });
      this.deltaTimer ??= setTimeout(() => this.flushDeltas(), DELTA_MS);
      return;
    }
    this.flushDeltas();
    switch (e.type) {
      case "assistant.started":
        this.streaming = { text: "", thinking: "", model: e.model };
        break;
      case "assistant.message":
        this.streaming = undefined;
        break;
      case "tool.started":
        this.running.set(e.call.id, "");
        break;
      case "tool.progress": {
        const text = (this.running.get(e.callId) ?? "") + e.text;
        this.running.set(e.callId, text.length > RUNNING_TAIL ? text.slice(-RUNNING_TAIL) : text);
        break;
      }
      case "tool.result":
        this.running.delete(e.callId);
        break;
      case "agent.tool.progress":
        this.agentTools.set(e.tool.callId, e.tool);
        break;
      case "agent.tool":
        this.agentTools.delete(e.callId);
        break;
      case "agent.model":
        this.agentModel = e.model;
        break;
      case "context.working":
        this.working = e.what;
        break;
      case "turn.idle":
      case "turn.ended":
        this.working = undefined;
        this.streaming = undefined;
        break;
      case "session.switched":
        this.ids.add(e.to);
        break;
      default:
        break;
    }
    if (e.type === "turn.ended" || e.type === "turn.idle") this.running.clear();
    if ("seq" in e) this.broadcast("logged", e, (e as LoggedEvent).seq);
    else this.broadcast("live", e);
    if (e.type === "session.switched") {
      // The browser reconnects to the new id; its history starts from that session's first event.
      this.broadcast("switched", { from: e.from, to: e.to });
    }
    if (e.type !== "tool.progress" && e.type !== "agent.tool.progress") this.scheduleState();
  }

  private flushDeltas(): void {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    if (this.deltas.length === 0) return;
    const batch = this.deltas;
    this.deltas = [];
    for (const d of batch) this.broadcast("delta", d);
  }

  scheduleState(): void {
    this.stateTimer ??= setTimeout(() => {
      this.stateTimer = undefined;
      if (this.clients.size > 0) this.broadcast("state", this.state());
    }, STATE_MS);
  }

  /** A workflow run's event, for the run viewer and the working indicator. */
  broadcastRun(event: unknown): void {
    this.broadcast("run", event);
  }

  /** Something a browser should see that is not a session event (a command's answer). */
  notify(level: "info" | "warning" | "error" | "success", text: string): void {
    this.broadcast("notice", { level, text });
  }

  state(): SessionState {
    const s = this.session;
    const stats = s.stats();
    const row = this.log.getSession(s.id);
    return {
      sessionId: s.id,
      cwd: this.handle.cwd,
      ...(row?.title ? { title: row.title } : {}),
      writable: true,
      busy: s.busy,
      shellRunning: s.shellRunning,
      queued: s.queued,
      waiting: s.waiting.map((m) => ({ id: m.id, text: typedText(m.text), steer: m.when === "steer" && s.steerable })),
      questions: s.pendingQuestions,
      assumptions: s.assumptions,
      approvals: s.pendingApprovals,
      todos: s.todos,
      ...(s.helpers.length > 0 ? { helpers: s.helpers.map((h) => ({ ...h, now: helperNow(h) })) } : {}),
      mode: s.mode,
      model: modelRef(s.model),
      modelName: s.model.name,
      contextWindow: s.model.contextWindow,
      reasoning: s.model.reasoning,
      ...(s.effort ? { effort: s.effort } : {}),
      ...(s.budget ? { budget: s.budget } : {}),
      allowed: s.allowedThisSession,
      stats: {
        turns: stats.turns,
        cost: stats.total.cost,
        input: stats.total.input,
        output: stats.total.output,
        cacheRead: stats.total.cacheRead,
        cacheWrite: stats.total.cacheWrite,
        contextTokens: stats.contextTokens,
        cacheHitRate: stats.cacheHitRate,
      },
      sandbox: s.sandboxActive(),
      ...(this.agentModel ? { agentModel: this.agentModel } : {}),
      ...(this.streaming ? { streaming: { ...this.streaming } } : {}),
      running: Object.fromEntries(this.running),
      agentTools: [...this.agentTools.values()],
      ...(this.working ? { working: this.working } : {}),
      ...this.extraState?.(),
    };
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.flushDeltas();
    if (this.stateTimer) clearTimeout(this.stateTimer);
    this.unsubscribe();
    this.broadcast("closed", {});
    for (const c of this.clients) c.end();
    this.clients.clear();
    await this.handle.dispose?.();
  }
}

/** How often a follower reads the log for events written by the other process. */
export const FOLLOW_MS = 500;

/**
 * A session open for writing in another Fry process (§4): this server reads its log and passes
 * new events on, and offers to take over once the lease is free.
 */
export class Follower implements Attachable {
  readonly clients = new Set<SseClient>();
  private lastSeq: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private holder: LeaseHolder | undefined;
  lastDetached = Date.now();

  constructor(
    readonly key: string,
    private readonly cwd: string,
    private readonly log: EventLog,
    holder: LeaseHolder,
  ) {
    this.holder = holder;
    this.lastSeq = log.events(key).at(-1)?.seq ?? 0;
    this.timer = setInterval(() => this.poll(), FOLLOW_MS);
    this.timer.unref();
  }

  currentId(): string {
    return this.key;
  }

  attach(client: SseClient, after: number): void {
    this.clients.add(client);
    client.res.on("close", () => {
      if (this.clients.delete(client) && this.clients.size === 0) this.lastDetached = Date.now();
    });
    for (const e of this.log.eventsAfter(this.key, after)) client.send("logged", e, e.seq);
    client.send("state", this.state());
  }

  /** Read new events; exported for tests, which do not wait for the timer. */
  poll(): void {
    const fresh = this.log.eventsAfter(this.key, this.lastSeq);
    for (const e of fresh) {
      this.lastSeq = e.seq;
      for (const c of this.clients) c.send("logged", e, e.seq);
    }
    const holder = this.log.leaseHolder(this.key);
    const changed = (holder?.pid ?? 0) !== (this.holder?.pid ?? 0);
    this.holder = holder;
    if (fresh.length > 0 || changed) for (const c of this.clients) c.send("state", this.state());
  }

  state(): SessionState {
    const events = this.log.events(this.key);
    let mode = "ask";
    let model = this.log.getSession(this.key)?.model ?? "";
    let todos: SessionState["todos"] = [];
    let turns = 0;
    let cost = 0;
    for (const e of events) {
      if (e.type === "mode.changed") mode = e.mode;
      if (e.type === "model.changed" || e.type === "session.started") model = e.model;
      if (e.type === "user.message") turns++;
      if (e.type === "assistant.message") cost += e.usage.cost;
      if (e.type === "tool.result" && e.name === "todo" && Array.isArray(e.details?.todos)) todos = e.details.todos as SessionState["todos"];
    }
    const row = this.log.getSession(this.key);
    return {
      sessionId: this.key,
      cwd: this.cwd,
      ...(row?.title ? { title: row.title } : {}),
      writable: false,
      ...(this.holder ? { holder: { pid: this.holder.pid, host: this.holder.host } } : {}),
      busy: false,
      shellRunning: false,
      queued: [],
      approvals: [],
      todos,
      mode,
      model,
      modelName: model,
      contextWindow: 0,
      reasoning: false,
      allowed: [],
      stats: { turns, cost, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextTokens: 0, cacheHitRate: 0 },
      sandbox: false,
      running: {},
      agentTools: [],
    };
  }

  /** The lease is free: the session can be opened for writing. */
  free(): boolean {
    return this.log.leaseHolder(this.key) === undefined;
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const c of this.clients) {
      c.send("closed", {});
      c.end();
    }
    this.clients.clear();
  }
}
