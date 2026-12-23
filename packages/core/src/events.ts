import type { ContextEventData } from "./context/events.js";
import type { PermissionMode } from "./permissions.js";
import type { ReturnReason } from "./quality/keeper.js";
import type { ProofLine, TurnProof } from "./quality/proof.js";
import type { Copy } from "./helpers/copy.js";
import type { HelperEnd, HelperRequest, HelperView } from "./helpers/types.js";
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
  /** `steer`: sent while the model was working and delivered in the middle of its turn. */
  | { type: "user.message"; text: string; steer?: boolean }
  // ── Phase 11: messages sent while Fry works ──
  /** A message waits: for the next step of this turn, or for the next turn. */
  /** A side question (`/btw`): kept for the record and its cost, never part of the conversation. */
  | { type: "aside.answered"; question: string; answer: string; model: string; usage: Usage; durationMs: number }
  | { type: "inbox.added"; id: string; text: string; when: "steer" | "next" }
  /** It no longer waits: the model got it, it went back to the user, or it moved to the session this one goes on in. */
  | { type: "inbox.removed"; id: string; reason: "delivered" | "returned" | "moved" }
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
  /** `compacted`: the conversation was summarised before the switch (Phase 4 §2.4). */
  | { type: "model.changed"; model: string; compacted?: boolean }
  // ── Phase 4: models and agents ──
  /** A request failed before any output and was retried on the next model in the chain. */
  | { type: "model.fallback"; from: string; to: string; reason: string }
  /** A provider key was rested and the next key in the pool used. Labels only, never keys. */
  | { type: "auth.rotated"; provider: string; from: string; to: string; reason: string }
  /** The ACP session behind this Fry session, for resuming it. */
  | { type: "agent.session"; agent: string; agentSessionId: string; harness?: "fry" }
  /** An agent backend's tool call, as last updated. Shown as a card; the agent ran it, not Fry. */
  | {
      type: "agent.tool";
      callId: string;
      title: string;
      /** ACP tool kind: read, edit, delete, move, search, execute, think, fetch, other. */
      kind: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      locations?: { path: string; line?: number }[];
      /** The shell command, when the agent says it. */
      command?: string;
      /** Text output, or a diff as { path, oldText, newText }. */
      content?: ({ type: "text"; text: string } | { type: "diff"; path: string; oldText?: string; newText: string })[];
      /** What a subagent started by this call used. */
      usage?: Usage;
      /** One of Fry's own tools, called by the agent: its name, and what Fry keeps of it for the receipt. */
      fry?: { name: string; details: Record<string, unknown> };
    }
  | { type: "worktree.created"; path: string; branch: string; task: string }
  | { type: "worktree.removed"; path: string; merged: boolean }
  | {
      type: "task.verified";
      task: string;
      passed: boolean;
      checks: { name: string; ok: boolean; tail: string }[];
      review?: { model: string; verdict: "pass" | "fail"; reasons: string[] };
    }
  | { type: "task.merged"; task: string; branch: string; commit: string }
  // ── Phase 14: helpers ──
  /** A helper was given work. It may have to wait before it begins. */
  | ({ type: "helper.started"; id: string } & Omit<HelperRequest, "own">)
  /** It works now, in this session, and in this copy of the project when it has one. */
  | { type: "helper.working"; id: string; childId: string; model: string; copy?: Copy }
  /** What came back. `waited`: as the result of the call that started it, so the model has it already. */
  | { type: "helper.ended"; id: string; agent: string; description: string; end: HelperEnd; usage: Usage; waited?: boolean }
  /** Something the model must know about a helper before its end. */
  | { type: "helper.note"; id: string; text: string }
  /** It belongs to the session this one goes on in. */
  | { type: "helper.moved"; id: string }
  | { type: "helper.dropped"; id: string }
  /** What happened meanwhile (jobs, helpers) was given to the model in the middle of its turn. */
  | { type: "news.given" }
  /** Project instruction files (AGENTS.md), sent ahead of the first user message. */
  | { type: "context.instructions"; files: { path: string; text: string; kind?: "memory" }[]; update?: boolean }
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
      by: "mode" | "rule" | "user" | "floor" | "hook" | "guardian";
      rule?: string;
      feedback?: string;
    }
  /** Auto mode: the guardian's review of a flagged call (Phase 6 §2). "ask" passed it to the user. */
  | {
      type: "permission.reviewed";
      callId: string;
      name: string;
      decision: "allow" | "deny" | "ask";
      reason: string;
      risk: "low" | "medium" | "high";
      model: string;
      ms: number;
      usage?: Usage;
      error?: string;
      /** Set when the guardian was skipped: "memo" (allowed before), "blocks" (too many blocks in a row). */
      skipped?: "memo" | "blocks";
    }
  | { type: "mode.changed"; mode: PermissionMode }
  /** A command the user ran with "!"; the model sees it with the next message. */
  | { type: "user.shell"; command: string; output: string; exitCode: number | null }
  // ── Phase 12: better code ──
  /** New problems the quick checks found after a change; the model reads them before its next step. */
  | { type: "check.report"; text: string }
  /** Fry sent the work back to the model instead of ending the turn. */
  | { type: "work.returned"; reason: ReturnReason; text: string }
  /** A reviewer with an empty context looked at a large change. */
  | { type: "work.reviewed"; childId: string; usage: Usage }
  /** What changed in the turn and what was checked, from Fry's own record. Just before turn.ended. */
  | { type: "turn.proof"; proof: TurnProof; line?: ProofLine }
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
  /** The model, or an MCP server, asks the user something. Answer with Session.answer. */
  | { type: "question.asked"; sessionId: string; request: import("./tools/ask-user.js").QuestionRequest }
  | { type: "question.closed"; sessionId: string; id: string }
  /** The model went on with this; the user can object with Session.object. */
  | { type: "assumption.made"; sessionId: string; assumption: import("./tools/ask-user.js").Assumption }
  /** The session continues under a new id after a handoff, or went back. */
  | { type: "session.switched"; sessionId: string; from: string; to: string }
  /** Fry is summarising or handing off; shown in the working indicator. */
  | { type: "context.working"; sessionId: string; what: "compacting" | "handing off" }
  /** A helper began, does something else, asks, or ended. */
  | { type: "helper.changed"; sessionId: string; helper: HelperView }
  | { type: "budget.warning"; sessionId: string; share: number; detail: string }
  /** An agent backend's tool call changed (live card updates); its final state is logged as `agent.tool`. */
  | { type: "agent.tool.progress"; sessionId: string; tool: AgentToolState }
  /** The todo list changed without a todo tool call (an agent backend's plan). Read `session.todos`. */
  /** The model an agent backend reports using (claude-opus-5-5…), for the status line. */
  | { type: "agent.model"; sessionId: string; agent: string; model: string }
  | { type: "todo.updated"; sessionId: string; todos: { content: string; status: "pending" | "in_progress" | "completed" }[] };

/** An agent backend's tool call as last reported: the payload of `agent.tool` and `agent.tool.progress`. */
export type AgentToolState = Omit<Extract<LoggedEventData, { type: "agent.tool" }>, "type">;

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
  /** Whether it can be taken back afterwards; worked out by Fry, never by the model. */
  undo?: string;
  /** Auto mode: why the guardian passed this to the user. */
  review?: string;
  /** A review gate (Phase 8 §10): why Fry asks whatever the mode. Answered one action at a time. */
  gate?: string;
  /** Set when an agent backend asked: its id, and the answers it offered. */
  agent?: { id: string; options: { optionId: string; name: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" }[] };
}

export type SessionEvent = LoggedEvent | TransientEvent;
