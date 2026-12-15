import { environmentSnapshot, snapshotsEqual } from "./environment.js";
import type { LoggedEvent, LoggedEventData, SessionEvent } from "./events.js";
import type { EventLog } from "./log.js";
import { lastSnapshot, projectConversation, type SessionStats, sessionStats } from "./projection.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import {
  type Effort,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  type Part,
  type StreamResult,
  ZERO_USAGE,
} from "./provider.js";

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
}

type Listener = (event: SessionEvent) => void;

/**
 * One conversation. Every turn reloads its history from the log, calls the model, and
 * appends the result, so a crash loses at most the response in flight and any number of
 * viewers can follow the same session through its events.
 */
export class Session {
  readonly id: string;
  private readonly opts: SessionOptions;
  private modelInfo: ModelInfo;
  private listeners = new Set<Listener>();
  private queue: string[] = [];
  private controller: AbortController | undefined;
  private running: Promise<void> | undefined;

  private constructor(id: string, opts: SessionOptions) {
    this.id = id;
    this.opts = opts;
    this.modelInfo = opts.model;
  }

  static create(opts: SessionOptions): Session {
    const ref = modelRef(opts.model);
    const id = opts.log.createSession({ cwd: opts.cwd, model: ref });
    opts.log.append(id, { type: "session.started", cwd: opts.cwd, model: ref, version: opts.version });
    return new Session(id, opts);
  }

  static resume(id: string, opts: SessionOptions): Session {
    if (!opts.log.getSession(id)) throw new Error(`No session ${id}`);
    const session = new Session(id, opts);
    if (sessionStats(opts.log.events(id)).model !== modelRef(opts.model)) {
      session.record({ type: "model.changed", model: modelRef(opts.model) });
    }
    return session;
  }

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

  get busy(): boolean {
    return this.running !== undefined;
  }

  get queued(): readonly string[] {
    return this.queue;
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

  /**
   * Send a message. While a turn is running the message is queued and runs next.
   * Resolves when the session is idle again.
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

  /** Stop the response in flight and drop queued messages. Work so far is kept. */
  abort(): void {
    this.queue = [];
    this.controller?.abort();
  }

  private async drain(first: string): Promise<void> {
    let next: string | undefined = first;
    while (next !== undefined) {
      await this.runTurn(next);
      next = this.queue.shift();
    }
  }

  private async runTurn(text: string): Promise<void> {
    const { log, provider, cwd } = this.opts;
    const before = log.events(this.id);

    const snapshot = (this.opts.snapshot ?? environmentSnapshot)(cwd);
    if (!snapshotsEqual(lastSnapshot(before), snapshot)) {
      this.record({ type: "context.snapshot", values: snapshot });
    }
    const isFirst = !before.some((e) => e.type === "user.message");
    this.record({ type: "user.message", text });
    if (isFirst) log.setTitle(this.id, titleFrom(text));

    const model = this.modelInfo;
    const ref = modelRef(model);
    const controller = new AbortController();
    this.controller = controller;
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
        messages: projectConversation(log.events(this.id)),
        sessionId: this.id,
        ...(this.opts.effort ? { effort: this.opts.effort } : {}),
        ...(this.opts.cacheRetention ? { cacheRetention: this.opts.cacheRetention } : {}),
        signal: controller.signal,
      });
      for await (const event of stream) {
        if (event.type === "done") {
          result = event.result;
          break;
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
        stopReason: controller.signal.aborted ? "aborted" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      this.controller = undefined;
    }
    result ??= {
      parts: partial,
      usage: ZERO_USAGE,
      stopReason: controller.signal.aborted ? "aborted" : "error",
      ...(controller.signal.aborted ? {} : { error: "The model stream ended without a result." }),
    };

    this.record({
      type: "assistant.message",
      model: ref,
      parts: result.parts,
      ...(result.native ? { native: result.native } : {}),
      usage: result.usage,
      stopReason: result.stopReason,
      ...(result.error ? { error: result.error } : {}),
      durationMs: Math.round(performance.now() - started),
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      ...(thinkingStart !== undefined ? { thinkingMs: thinkingMs ?? Math.round(performance.now() - thinkingStart) } : {}),
    });
  }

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
    this.opts.provider.closeSession?.(this.id);
    this.listeners.clear();
  }
}

function appendDelta(parts: Part[], kind: "text" | "thinking", delta: string): void {
  const last = parts.at(-1);
  if (last && last.type === kind) last.text += delta;
  else parts.push({ type: kind, text: delta });
}

export function titleFrom(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}
