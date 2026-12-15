import type { NativeMessage, Part, StopReason, Usage } from "./provider.js";

/**
 * Events written to the session log. Everything the model sees is logged, so the log
 * alone is enough to resume, replay, fork or audit a session.
 */
export type LoggedEventData =
  | { type: "session.started"; cwd: string; model: string; version: string }
  /** Volatile environment facts, sent to the model as a user-role note only when they change. */
  | { type: "context.snapshot"; values: Record<string, string> }
  | { type: "user.message"; text: string }
  | {
      type: "assistant.message";
      model: string;
      parts: Part[];
      native?: NativeMessage;
      usage: Usage;
      stopReason: StopReason;
      error?: string;
      durationMs: number;
      /** Time to the first streamed token, when there was one. */
      firstTokenMs?: number;
      /** Time spent streaming thinking before the answer began, when the model thought. */
      thinkingMs?: number;
    }
  | { type: "model.changed"; model: string };

export type LoggedEventType = LoggedEventData["type"];

export type LoggedEvent = LoggedEventData & {
  sessionId: string;
  seq: number;
  ts: number;
};

export type EventOf<T extends LoggedEventType> = Extract<LoggedEvent, { type: T }>;

/**
 * Events that only exist while a session is running. Deltas are not logged: the final
 * assistant message is, which keeps the log small and replay exact.
 */
export type TransientEvent =
  | { type: "assistant.started"; sessionId: string; model: string; ts: number }
  | { type: "assistant.delta"; sessionId: string; kind: "text" | "thinking"; text: string }
  | { type: "turn.queued"; sessionId: string; text: string; queueLength: number }
  | { type: "turn.idle"; sessionId: string };

export type SessionEvent = LoggedEvent | TransientEvent;
