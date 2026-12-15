import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentSnapshot, snapshotsEqual } from "./environment.js";
import type { LoggedEvent, LoggedEventData, PermissionRequest, SessionEvent } from "./events.js";
import { type InstructionFile, loadInstructions } from "./instructions.js";
import type { EventLog } from "./log.js";
import { checkPermission, type PermissionInput, type PermissionMode, type PermissionRules, suggestRule } from "./permissions.js";
import { lastSnapshot, projectConversation, type SessionStats, sessionStats } from "./projection.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import {
  type Effort,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  type Part,
  type StopReason,
  type StreamResult,
  type ToolCallPart,
  type ToolSchema,
  ZERO_USAGE,
} from "./provider.js";
import { Redactor } from "./tools/redact.js";
import { builtinTools, createToolState, toolSchemas } from "./tools/registry.js";
import { Scheduler } from "./tools/scheduler.js";
import { type AnyTool, type TodoItem, ToolError, type ToolSessionState } from "./tools/types.js";
import { coerceArgs, validateArgs } from "./tools/validate.js";

export interface SessionOptions {
  log: EventLog;
  provider: ModelProvider;
  model: ModelInfo;
  cwd: string;
  version: string;
  effort?: Effort;
  cacheRetention?: "short" | "long" | "none";
  systemPrompt?: string;
  /** Override for tests. */
  snapshot?: (cwd: string) => Record<string, string>;
  /** Tools the model may use. Defaults to the built-in set. */
  tools?: AnyTool[];
  /** Permission mode. On resume, the session's last mode is used when this is not given. */
  mode?: PermissionMode;
  rules?: PermissionRules;
  /** The user's config folder, searched for a personal AGENTS.md. */
  configDir?: string;
  /** Instruction files to send instead of searching for them; `false` sends none. */
  instructions?: InstructionFile[] | false;
  /** Folder for oversized tool output; each session gets a subfolder. */
  spillRoot?: string;
  /** Model calls allowed in one turn. */
  maxSteps?: number;
  redactor?: Redactor;
}

export interface ApprovalResponse {
  decision: "allow-once" | "allow-session" | "deny";
  feedback?: string;
}

type Listener = (event: SessionEvent) => void;

interface Decision {
  allow: boolean;
  by: "mode" | "rule" | "user" | "floor";
  rule?: string;
  reason?: string;
  feedback?: string;
  interrupted?: boolean;
}

interface CallOutcome {
  content: string;
  details?: Record<string, unknown>;
  isError: boolean;
  durationMs: number;
  decision?: Decision;
}

interface StepOutcome {
  calls: ToolCallPart[];
  stopReason: StopReason;
  halt: boolean;
}

const DEFAULT_MAX_STEPS = 100;
const NUDGE_AT = 3;
const HALT_AT = 6;

/**
 * One conversation. A turn is one or more steps: the model is called, the tools it asks
 * for run, their results go back, and the model is called again until it answers without
 * tools. Every model call rebuilds its input from the log, so the log alone is enough to
 * resume, replay or audit a session.
 */
export class Session {
  readonly id: string;
  private readonly opts: SessionOptions;
  private modelInfo: ModelInfo;
  private listeners = new Set<Listener>();
  private queue: string[] = [];
  private controller: AbortController | undefined;
  private running: Promise<void> | undefined;
  private readonly tools: AnyTool[];
  private readonly toolsByName: Map<string, AnyTool>;
  private readonly schemas: ToolSchema[];
  private readonly state: ToolSessionState;
  private readonly redactor: Redactor;
  private permissionMode: PermissionMode;
  private sessionRules: string[] = [];
  private approvals = new Map<string, { request: PermissionRequest; input: PermissionInput; resolve: (d: Decision) => void }>();
  private repeats = new Map<string, number>();

  private constructor(id: string, opts: SessionOptions, mode: PermissionMode) {
    this.id = id;
    this.opts = opts;
    this.modelInfo = opts.model;
    this.permissionMode = mode;
    this.tools = [...(opts.tools ?? builtinTools())].sort((a, b) => a.name.localeCompare(b.name));
    this.toolsByName = new Map(this.tools.map((t) => [t.name, t]));
    this.schemas = toolSchemas(this.tools);
    this.state = createToolState(opts.cwd, join(opts.spillRoot ?? join(tmpdir(), "fry-spill"), id));
    this.redactor = opts.redactor ?? new Redactor();
  }

  static create(opts: SessionOptions): Session {
    const ref = modelRef(opts.model);
    const id = opts.log.createSession({ cwd: opts.cwd, model: ref });
    opts.log.append(id, { type: "session.started", cwd: opts.cwd, model: ref, version: opts.version });
    const session = new Session(id, opts, opts.mode ?? "ask");
    if (session.permissionMode !== "ask") session.record({ type: "mode.changed", mode: session.permissionMode });
    return session;
  }

  static resume(id: string, opts: SessionOptions): Session {
    if (!opts.log.getSession(id)) throw new Error(`No session ${id}`);
    const events = opts.log.events(id);
    let mode: PermissionMode = "ask";
    let todos: TodoItem[] = [];
    for (const e of events) {
      if (e.type === "mode.changed") mode = e.mode;
      if (e.type === "tool.result" && e.name === "todo" && Array.isArray(e.details?.todos)) todos = e.details.todos as TodoItem[];
    }
    const session = new Session(id, opts, mode);
    session.state.todos = todos;
    if (sessionStats(events).model !== modelRef(opts.model)) {
      session.record({ type: "model.changed", model: modelRef(opts.model) });
    }
    if (opts.mode && opts.mode !== mode) session.setMode(opts.mode);
    return session;
  }

  // ── state ──────────────────────────────────────────────────────

  get model(): ModelInfo {
    return this.modelInfo;
  }

  get effort(): Effort | undefined {
    return this.opts.effort;
  }

  setEffort(effort: Effort | undefined): void {
    if (effort) this.opts.effort = effort;
    else delete this.opts.effort;
  }

  get mode(): PermissionMode {
    return this.permissionMode;
  }

  setMode(mode: PermissionMode): void {
    if (mode === this.permissionMode) return;
    this.permissionMode = mode;
    this.record({ type: "mode.changed", mode });
    // Calls waiting for approval are judged again: switching to full mode answers them.
    for (const [id, entry] of this.approvals) {
      const verdict = checkPermission(entry.input, mode, this.effectiveRules());
      if (verdict.decision === "ask") continue;
      this.settleApproval(id, {
        allow: verdict.decision === "allow",
        by: verdict.by,
        ...(verdict.rule ? { rule: verdict.rule } : {}),
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
  }

  private effectiveRules(): PermissionRules {
    return { ...this.opts.rules, allow: [...(this.opts.rules?.allow ?? []), ...this.sessionRules] };
  }

  get todos(): readonly TodoItem[] {
    return this.state.todos;
  }

  get pendingApprovals(): readonly PermissionRequest[] {
    return [...this.approvals.values()].map((a) => a.request);
  }

  /** Rules added with "allow for this session". */
  get allowedThisSession(): readonly string[] {
    return this.sessionRules;
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  get queued(): readonly string[] {
    return this.queue;
  }

  get toolNames(): string[] {
    return this.tools.map((t) => t.name);
  }

  events(): LoggedEvent[] {
    return this.opts.log.events(this.id);
  }

  stats(): SessionStats {
    return sessionStats(this.events());
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setModel(model: ModelInfo): void {
    if (modelRef(model) === modelRef(this.modelInfo)) return;
    this.modelInfo = model;
    this.record({ type: "model.changed", model: modelRef(model) });
  }

  // ── input ──────────────────────────────────────────────────────

  /**
   * Send a message. While a turn is running the message waits and is delivered at the next
   * step boundary, or starts the next turn. Resolves when the session is idle again.
   */
  prompt(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return this.running ?? Promise.resolve();
    if (this.running) {
      this.queue.push(trimmed);
      this.emit({ type: "turn.queued", sessionId: this.id, text: trimmed, queueLength: this.queue.length });
      return this.running;
    }
    this.running = this.drain(trimmed).finally(() => {
      this.running = undefined;
      this.emit({ type: "turn.idle", sessionId: this.id });
    });
    return this.running;
  }

  /** Stop the step in flight, its tools and any approval prompts, and drop waiting messages. */
  abort(): void {
    this.queue = [];
    this.controller?.abort();
  }

  /** Answer a permission request. */
  respond(callId: string, response: ApprovalResponse): void {
    const entry = this.approvals.get(callId);
    if (!entry) return;
    if (response.decision === "allow-session") {
      const rule = entry.request.suggestedRule;
      if (!this.sessionRules.includes(rule)) this.sessionRules.push(rule);
      // Other calls waiting on the same rule are covered by it now.
      for (const [id, other] of this.approvals) {
        if (id !== callId && other.request.suggestedRule === rule) this.settleApproval(id, { allow: true, by: "rule", rule });
      }
    }
    this.settleApproval(callId, {
      allow: response.decision !== "deny",
      by: "user",
      ...(response.decision === "allow-session" ? { rule: entry.request.suggestedRule } : {}),
      ...(response.feedback ? { feedback: response.feedback } : {}),
    });
  }

  /** Run a command the user typed with "!". The output reaches the model with the next message. */
  async runShell(command: string): Promise<void> {
    const bash = this.toolsByName.get("bash");
    const trimmed = command.trim();
    if (!bash || !trimmed) return;
    const controller = new AbortController();
    let output: string;
    let exitCode: number | null = null;
    try {
      const out = await bash.execute({ command: trimmed, timeout: 600 }, {
        state: this.state,
        callId: `shell-${Date.now()}`,
        signal: controller.signal,
        progress: () => {},
      });
      output = out.content;
      const code = out.details?.exitCode;
      exitCode = typeof code === "number" ? code : out.isError ? 1 : 0;
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
      exitCode = null;
    }
    this.record({ type: "user.shell", command: trimmed, output: this.redactor.redact(output), exitCode });
  }

  // ── turns ──────────────────────────────────────────────────────

  private async drain(first: string): Promise<void> {
    let next: string | undefined = first;
    while (next !== undefined) {
      await this.runTurn(next);
      next = this.queue.shift();
    }
  }

  private async runTurn(text: string): Promise<void> {
    const { log, cwd } = this.opts;
    const before = log.events(this.id);

    const snapshot = { ...(this.opts.snapshot ?? environmentSnapshot)(cwd), "permission mode": this.permissionMode };
    if (!snapshotsEqual(lastSnapshot(before), snapshot)) this.record({ type: "context.snapshot", values: snapshot });
    const isFirst = !before.some((e) => e.type === "user.message");
    if (isFirst) {
      const files = this.opts.instructions === false ? [] : (this.opts.instructions ?? loadInstructions(cwd, this.opts.configDir ?? ""));
      if (files.length > 0) this.record({ type: "context.instructions", files });
    }
    this.record({ type: "user.message", text });
    if (isFirst) log.setTitle(this.id, titleFrom(text));

    const controller = new AbortController();
    this.controller = controller;
    this.repeats.clear();
    const maxSteps = this.opts.maxSteps ?? DEFAULT_MAX_STEPS;
    try {
      for (let step = 1; ; step++) {
        if (step > maxSteps) {
          this.record({ type: "notice", level: "warning", text: `Stopped after ${maxSteps} steps. Say "continue" to carry on.` });
          break;
        }
        this.emit({ type: "turn.step", sessionId: this.id, step });
        const outcome = await this.step(controller.signal);
        if (controller.signal.aborted || outcome.halt) break;
        if (outcome.stopReason === "error") break;
        if (outcome.calls.length === 0) {
          if (outcome.stopReason === "length") {
            this.record({ type: "notice", level: "warning", text: 'The reply hit the output limit. Say "continue" for the rest.' });
          }
          break;
        }
        // Steering: messages typed during this step go in before the next model call.
        for (const queued of this.queue.splice(0)) this.record({ type: "user.message", text: queued });
      }
    } finally {
      this.controller = undefined;
    }
  }

  private async step(signal: AbortSignal): Promise<StepOutcome> {
    const { log, provider } = this.opts;
    const model = this.modelInfo;
    const ref = modelRef(model);
    const scheduler = new Scheduler();
    const outcomes = new Map<string, Promise<CallOutcome>>();
    const started = performance.now();
    let firstTokenMs: number | undefined;
    let thinkingStart: number | undefined;
    let thinkingMs: number | undefined;
    this.emit({ type: "assistant.started", sessionId: this.id, model: ref, ts: Date.now() });

    let result: StreamResult | undefined;
    const partial: Part[] = [];
    try {
      const stream = provider.stream({
        model,
        system: this.opts.systemPrompt ?? SYSTEM_PROMPT,
        messages: projectConversation(log.events(this.id), this.opts.cwd),
        tools: this.schemas,
        sessionId: this.id,
        ...(this.opts.effort ? { effort: this.opts.effort } : {}),
        ...(this.opts.cacheRetention ? { cacheRetention: this.opts.cacheRetention } : {}),
        signal,
      });
      for await (const event of stream) {
        if (event.type === "done") {
          result = event.result;
          break;
        }
        if (event.type === "toolcall.start") {
          this.emit({ type: "tool.pending", sessionId: this.id, callId: event.id, name: event.name });
          continue;
        }
        if (event.type === "toolcall") {
          // Start at once: the model may still be writing the rest of its reply.
          if (!outcomes.has(event.call.id)) outcomes.set(event.call.id, this.startCall(event.call, scheduler, signal));
          partial.push(event.call);
          continue;
        }
        const now = performance.now();
        firstTokenMs ??= Math.round(now - started);
        if (event.type === "thinking") thinkingStart ??= now;
        else if (thinkingStart !== undefined) thinkingMs ??= Math.round(now - thinkingStart);
        appendDelta(partial, event.type, event.delta);
        this.emit({ type: "assistant.delta", sessionId: this.id, kind: event.type, text: event.delta });
      }
    } catch (error) {
      result = {
        parts: partial,
        usage: ZERO_USAGE,
        stopReason: signal.aborted ? "aborted" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    result ??= {
      parts: partial,
      usage: ZERO_USAGE,
      stopReason: signal.aborted ? "aborted" : "error",
      ...(signal.aborted ? {} : { error: "The model stream ended without a result." }),
    };

    // A call that started must be in the log, or its effects would be invisible to the model.
    const logged = new Set(result.parts.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])));
    const parts = [...result.parts];
    for (const p of partial) if (p.type === "toolCall" && !logged.has(p.id)) parts.push(p);

    this.record({
      type: "assistant.message",
      model: ref,
      parts,
      ...(result.native && parts.length === result.parts.length ? { native: result.native } : {}),
      usage: result.usage,
      stopReason: result.stopReason,
      ...(result.error ? { error: result.error } : {}),
      durationMs: Math.round(performance.now() - started),
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      ...(thinkingStart !== undefined ? { thinkingMs: thinkingMs ?? Math.round(performance.now() - thinkingStart) } : {}),
    });

    // Commit results in the order the model made the calls.
    const calls = parts.filter((p): p is ToolCallPart => p.type === "toolCall");
    let halt = false;
    for (const call of calls) {
      const pending = outcomes.get(call.id) ?? this.startCall(call, scheduler, signal);
      const outcome = await pending;
      // Routine calls the mode allows are not worth an audit entry; denials, rules and people are.
      if (outcome.decision && !outcome.decision.interrupted && !(outcome.decision.allow && outcome.decision.by === "mode")) {
        const d = outcome.decision;
        this.record({
          type: "permission.decided",
          callId: call.id,
          name: call.name,
          decision: d.allow ? "allow" : "deny",
          by: d.by,
          ...(d.rule ? { rule: d.rule } : {}),
          ...(d.feedback ? { feedback: d.feedback } : {}),
        });
      }
      let content = outcome.content;
      const key = `${call.name}:${stableJson(call.args)}`;
      const count = (this.repeats.get(key) ?? 0) + 1;
      this.repeats.set(key, count);
      if (count >= HALT_AT) halt = true;
      else if (count >= NUDGE_AT) {
        content += `\n\n[Note: this is call number ${count} with exactly these arguments in this turn. Try a different approach.]`;
      }
      this.record({
        type: "tool.result",
        callId: call.id,
        name: call.name,
        content,
        ...(outcome.details ? { details: outcome.details } : {}),
        isError: outcome.isError,
        durationMs: outcome.durationMs,
      });
    }
    await scheduler.idle();
    if (halt) {
      this.record({ type: "notice", level: "warning", text: "Stopped: the same tool call was repeated six times. Try rephrasing the request." });
    }
    return { calls, stopReason: result.stopReason, halt };
  }

  /** Validate, check permission, and schedule one tool call. Never rejects. */
  private startCall(call: ToolCallPart, scheduler: Scheduler, signal: AbortSignal): Promise<CallOutcome> {
    this.emit({ type: "tool.started", sessionId: this.id, call, ts: Date.now() });
    const fail = (content: string): Promise<CallOutcome> => Promise.resolve({ content, isError: true, durationMs: 0 });

    const tool = this.toolsByName.get(call.name);
    if (!tool) return fail(`There is no tool called "${call.name}". Available tools: ${this.toolNames.join(", ")}.`);
    const args = coerceArgs(tool.parameters, call.args);
    const problem = validateArgs(tool.parameters, args);
    if (problem) return fail(`Invalid arguments for ${tool.name}: ${problem}.`);
    let action: ReturnType<AnyTool["describe"]>;
    try {
      action = tool.describe(args, this.state);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const input: PermissionInput = { tool: tool.name, kind: tool.kind, subject: action.subject, paths: action.paths, root: this.opts.cwd };
    const verdict = checkPermission(input, this.permissionMode, this.effectiveRules());
    const gate: Promise<Decision> =
      verdict.decision === "ask"
        ? this.requestApproval(call, tool, args, action, input, signal)
        : Promise.resolve({
            allow: verdict.decision === "allow",
            by: verdict.by,
            ...(verdict.rule ? { rule: verdict.rule } : {}),
            ...(verdict.reason ? { reason: verdict.reason } : {}),
          });

    return scheduler
      .schedule(tool.kind, action.paths, async (): Promise<CallOutcome> => {
        const decision = await gate;
        if (decision.interrupted || signal.aborted) {
          return { content: "Interrupted by the user before this ran.", isError: true, durationMs: 0, decision };
        }
        if (!decision.allow) return { content: denialText(decision), isError: true, durationMs: 0, decision };
        const t0 = performance.now();
        try {
          const out = await tool.execute(args, {
            state: this.state,
            callId: call.id,
            signal,
            progress: (text) => this.emit({ type: "tool.progress", sessionId: this.id, callId: call.id, text }),
          });
          return {
            content: this.redactor.redact(out.content),
            ...(out.details ? { details: out.details } : {}),
            isError: out.isError ?? false,
            durationMs: Math.round(performance.now() - t0),
            decision,
          };
        } catch (error) {
          const message = error instanceof ToolError ? error.message : `${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`;
          return {
            content: this.redactor.redact(message),
            ...(error instanceof ToolError && error.details ? { details: error.details } : {}),
            isError: true,
            durationMs: Math.round(performance.now() - t0),
            decision,
          };
        }
      })
      .catch((error: unknown) => ({ content: `Internal error: ${String(error)}`, isError: true, durationMs: 0 }));
  }

  private async requestApproval(
    call: ToolCallPart,
    tool: AnyTool,
    args: Record<string, unknown>,
    action: ReturnType<AnyTool["describe"]>,
    input: PermissionInput,
    signal: AbortSignal,
  ): Promise<Decision> {
    let detail: string | undefined;
    try {
      detail = await tool.preview?.(args, this.state);
    } catch {
      detail = undefined;
    }
    if (signal.aborted) return { allow: false, by: "user", interrupted: true };
    const request: PermissionRequest = {
      callId: call.id,
      tool: tool.name,
      title: action.title,
      ...(detail ? { detail } : {}),
      suggestedRule: suggestRule(tool.name, tool.kind, action.subject),
    };
    return new Promise<Decision>((resolve) => {
      const onAbort = () => this.settleApproval(call.id, { allow: false, by: "user", interrupted: true });
      this.approvals.set(call.id, {
        request,
        input,
        resolve: (d) => {
          signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.emit({ type: "permission.requested", sessionId: this.id, request });
    });
  }

  private settleApproval(callId: string, decision: Decision): void {
    const entry = this.approvals.get(callId);
    if (!entry) return;
    this.approvals.delete(callId);
    entry.resolve(decision);
    this.emit({ type: "permission.resolved", sessionId: this.id, callId });
  }

  // ── plumbing ───────────────────────────────────────────────────

  /** Persist first, then publish: a viewer never sees an event the log does not have. */
  private record(data: LoggedEventData): LoggedEvent {
    const event = this.opts.log.append(this.id, data);
    this.emit(event);
    return event;
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken viewer must not break the session.
      }
    }
  }

  close(): void {
    this.abort();
    for (const job of this.state.jobs.values()) {
      if (job.exitCode === undefined) job.kill();
    }
    this.opts.provider.closeSession?.(this.id);
    this.listeners.clear();
  }
}

function denialText(d: Decision): string {
  if (d.by === "user") {
    return d.feedback
      ? `The user declined this call and said: "${d.feedback}"`
      : "The user declined this call. Do not retry it; ask what they would like instead, or take a different approach.";
  }
  return d.reason ?? "This call is not allowed.";
}

function appendDelta(parts: Part[], kind: "text" | "thinking", delta: string): void {
  const last = parts.at(-1);
  if (last && last.type === kind) last.text += delta;
  else parts.push({ type: kind, text: delta });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function titleFrom(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}
