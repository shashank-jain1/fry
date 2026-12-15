import type { ContextEventData } from "./context/events.js";
import type { PermissionMode } from "./permissions.js";
import type { NativeMessage, Part, StopReason, ToolCallPart, Usage } from "./provider.js";

/**
 * Events written to the session log. Everything the model sees is logged, so the log
 * alone is enough to resume, replay, fork or audit a session.
 */
export type LoggedEventData =
  | { type: "session.started"; cwd: string; model: string; version: string; parentId?: string; kind?: "handoff" | "subagent" }
  | ContextEventData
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
      /** Short hashes of the system prompt and tool list that were sent, to explain cache misses. */
      request?: { system: string; tools: string };
    }
  | { type: "model.changed"; model: string }
  /** Project instruction files (AGENTS.md), sent ahead of the first user message. */
  | { type: "context.instructions"; files: { path: string; text: string }[]; update?: boolean }
  /** The result of one tool call. Every call gets exactly one, in the order the model made them. */
  | {
      type: "tool.result";
      callId: string;
      name: string;
      /** What the model reads. */
      content: string;
      /** Structured data for the UI. Never sent to the model. */
      details?: Record<string, unknown>;
      isError: boolean;
      durationMs: number;
    }
  /** Who or what allowed or refused a tool call. */
  | {
      type: "permission.decided";
      callId: string;
      name: string;
      decision: "allow" | "deny";
      by: "mode" | "rule" | "user" | "floor" | "hook";
      rule?: string;
      feedback?: string;
    }
  | { type: "mode.changed"; mode: PermissionMode }
  /** A command the user ran with "!"; the model sees it with the next message. */
  | { type: "user.shell"; command: string; output: string; exitCode: number | null }
  /** A turn finished, for whatever reason. Lets every turn get a summary, even one that stopped early. */
  | { type: "turn.ended"; reason: TurnEndReason }
  /** A workflow the user ran from this session finished; the model sees it with the next message. */
  | { type: "workflow.result"; runId: string; name: string; status: "done" | "failed" | "stopped"; output: string; error?: string; cost: number }
  /** Messages from hooks for the user (warnings, systemMessage). Never sent to the model. */
  | { type: "hook.message"; event: string; text: string }
  // ── workflow runs: sessions of their own, whose model is "workflow:<name>" ──
  | { type: "workflow.started"; name: string; source: string; digest: string; inputs: Record<string, unknown> }
  | {
      type: "workflow.step";
      /** Deterministic step path, e.g. "fix-loop[1].test" or "reviews.security". */
      path: string;
      status: "started" | "finished" | "failed" | "skipped";
      output?: unknown;
      ok?: boolean;
      /** The child session that ran an agent step. */
      childId?: string;
      model?: string;
      usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
      error?: string;
    }
  | { type: "workflow.finished"; status: "done" | "failed" | "stopped"; output?: unknown; error?: string }
  /** A notice from Fry itself, such as a limit being reached. Shown to the user, not the model. */
  | { type: "notice"; level: "info" | "warning" | "error"; text: string };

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
  | { type: "turn.idle"; sessionId: string }
  | { type: "turn.step"; sessionId: string; step: number }
  /** A command the user typed with "!" started; its output follows as shell.progress. */
  | { type: "shell.started"; sessionId: string; command: string }
  | { type: "shell.progress"; sessionId: string; text: string }
  /** The model began writing a tool call. */
  | { type: "tool.pending"; sessionId: string; callId: string; name: string }
  /** A tool call is complete and has been accepted for running (it may still wait for approval or its turn). */
  | { type: "tool.started"; sessionId: string; call: ToolCallPart; ts: number }
  /** Live output from a running tool, such as shell output. */
  | { type: "tool.progress"; sessionId: string; callId: string; text: string }
  | { type: "permission.requested"; sessionId: string; request: PermissionRequest }
  | { type: "permission.resolved"; sessionId: string; callId: string }
  /** The session continues under a new id after a handoff, or went back. */
  | { type: "session.switched"; sessionId: string; from: string; to: string }
  /** Fry is summarising or handing off; shown in the working indicator. */
  | { type: "context.working"; sessionId: string; what: "compacting" | "handing off" }
  | { type: "budget.warning"; sessionId: string; share: number; detail: string };

/** Why a turn ended. "done" means the model answered without asking for more tools. */
export type TurnEndReason = "done" | "interrupted" | "error" | "step-limit" | "budget" | "repeated" | "hook";

/** A tool call waiting for the user's approval. */
export interface PermissionRequest {
  callId: string;
  tool: string;
  /** One line describing the action, e.g. the command or the file path. */
  title: string;
  /** Extra detail to show, e.g. a diff. */
  detail?: string;
  /** The rule "allow for this session" would add, e.g. "bash(pnpm test*)". */
  suggestedRule: string;
}

export type SessionEvent = LoggedEvent | TransientEvent;
