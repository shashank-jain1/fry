import type { EventOf, LoggedEvent } from "../events.js";
import { renderInstructions } from "../instructions.js";
import { projectConversation, renderSnapshot } from "../projection.js";
import type { ConversationMessage } from "../provider.js";
import type { RestoreSet } from "./events.js";

/** Anything that can return a session's events: the log, or a fixture in tests. */
export interface EventSource {
  events(sessionId: string): LoggedEvent[];
}

/** What a cleared tool result looks like to the model. */
export function prunedPlaceholder(callId: string, length: number): string {
  return `[Output cleared to save context (${length} characters). Use session_search with call id "${callId}" to get it back.]`;
}

/**
 * Apply rewinds: a `conversation.rewound` event hides everything after its `toSeq` and
 * before itself; a `conversation.restored` event shows that range again.
 */
export function visibleEvents(events: readonly LoggedEvent[]): LoggedEvent[] {
  const hidden = new Map<number, [number, number]>();
  for (const e of events) {
    if (e.type === "conversation.rewound" && e.conversation) hidden.set(e.seq, [e.toSeq, e.seq]);
    else if (e.type === "conversation.restored") hidden.delete(e.rewindSeq);
  }
  if (hidden.size === 0) return [...events];
  const ranges = [...hidden.values()];
  return events.filter((e) => !ranges.some(([from, to]) => e.seq > from && e.seq < to));
}

/** The compaction in force, if any: the last one that has not been rewound. */
export function activeCompaction(visible: readonly LoggedEvent[]): EventOf<"context.compacted"> | undefined {
  for (let i = visible.length - 1; i >= 0; i--) {
    const e = visible[i]!;
    if (e.type === "context.compacted") return e;
  }
  return undefined;
}

/** Ids of every tool call whose output has been cleared. */
export function prunedCalls(visible: readonly LoggedEvent[]): Set<string> {
  const ids = new Set<string>();
  for (const e of visible) if (e.type === "context.pruned") for (const id of e.callIds) ids.add(id);
  return ids;
}

/**
 * The events the model's view is built from, after rewinds, compaction and pruning:
 * - events before the active compaction's kept tail are replaced by one synthetic user
 *   message holding the summary and the restore set
 * - a handoff brief becomes the session's first user message
 * - cleared tool results carry a placeholder instead of their output
 */
export function effectiveEvents(events: readonly LoggedEvent[], cwd = ""): LoggedEvent[] {
  const visible = visibleEvents(events);
  const compaction = activeCompaction(visible);
  const pruned = prunedCalls(visible);
  const out: LoggedEvent[] = [];
  if (compaction) {
    out.push(synthetic(compaction, renderCompactionHead(compaction.summary, compaction.restored, cwd)));
  }
  for (const e of visible) {
    if (compaction && e.seq < compaction.firstKeptSeq) continue;
    if (e.type === "context.handoff") {
      out.push(synthetic(e, renderHandoffBrief(e, cwd)));
    } else if (e.type === "tool.result" && pruned.has(e.callId)) {
      out.push({ ...e, content: prunedPlaceholder(e.callId, e.content.length) });
    } else {
      out.push(e);
    }
  }
  return out;
}

function synthetic(at: LoggedEvent, text: string): LoggedEvent {
  return { type: "user.message", text, sessionId: at.sessionId, seq: at.seq, ts: at.ts };
}

/**
 * The conversation to send for a session. A forked subagent starts from its parent's
 * conversation as it was at the fork point, so its first request shares the parent's
 * cached prefix.
 */
export function conversationFor(source: EventSource, sessionId: string, cwd = ""): ConversationMessage[] {
  return projectConversation(eventsFor(source, sessionId, cwd), cwd);
}

export function eventsFor(source: EventSource, sessionId: string, cwd = ""): LoggedEvent[] {
  const own = source.events(sessionId);
  const fork = own.find((e) => e.type === "context.fork");
  if (fork?.type !== "context.fork") return effectiveEvents(own, cwd);
  const parent = source.events(fork.parentId).filter((e) => e.seq <= fork.uptoSeq);
  // The child's own session header and environment note would only repeat the parent's.
  const rest = own.filter((e) => e.type !== "session.started" && e.type !== "context.fork" && e.type !== "context.snapshot");
  return [...effectiveEvents(parent, cwd), ...effectiveEvents(rest, cwd)];
}

// ── rendering ────────────────────────────────────────────────────

export function renderRestoreSet(restored: RestoreSet, cwd: string): string {
  const blocks: string[] = [];
  if (restored.instructions.length > 0) blocks.push(renderInstructions(restored.instructions, cwd));
  if (Object.keys(restored.snapshot).length > 0) blocks.push(renderSnapshot(restored.snapshot));
  if (restored.plan) blocks.push(`<approved-plan>\n${restored.plan}\n</approved-plan>`);
  if (restored.todos.length > 0) {
    const mark = { completed: "x", in_progress: ">", pending: " " } as const;
    blocks.push(`<todos>\n${restored.todos.map((t) => `[${mark[t.status]}] ${t.content}`).join("\n")}\n</todos>`);
  }
  if (restored.files.length > 0) {
    const files = restored.files.map((f) => {
      const range = f.shownLines < f.totalLines ? ` lines="1-${f.shownLines} of ${f.totalLines}"` : ` lines="${f.totalLines}"`;
      return `<file path="${f.path}"${range}>\n${f.text}\n</file>`;
    });
    blocks.push(`<recent-files>\nThe files you worked with most recently, as they are on disk now.\n${files.join("\n")}\n</recent-files>`);
  }
  return blocks.join("\n\n");
}

export function renderCompactionHead(summary: string, restored: RestoreSet, cwd: string): string {
  const parts = [
    `<conversation-summary>\nThe conversation grew too long for the context window. Everything before this point was replaced by the summary below, which you wrote. Messages after it are verbatim. Exact earlier details, including full tool output, can be looked up with the session_search tool.\n\n${summary.trim()}\n</conversation-summary>`,
    renderRestoreSet(restored, cwd),
  ];
  return parts.filter(Boolean).join("\n\n");
}

export function renderHandoffBrief(event: EventOf<"context.handoff">, cwd: string): string {
  const files = event.files.length
    ? `<files-touched>\n${event.files.map((f) => `${f.changed ? "changed" : "read   "}  ${f.path}`).join("\n")}\n</files-touched>`
    : "";
  const spills = event.spills.length ? `<saved-output>\nFull tool output saved earlier:\n${event.spills.join("\n")}\n</saved-output>` : "";
  const parts = [
    `<session-handoff from="${event.parentId}">\nThis session continues an earlier one that ran out of context. The brief below was written at the end of that session. Carry on from its "Next move" without asking the user to repeat anything. The earlier session is searchable with the session_search tool for exact details.\n\n${event.summary.trim()}\n</session-handoff>`,
    files,
    spills,
    renderRestoreSet(event.restored, cwd),
  ];
  return parts.filter(Boolean).join("\n\n");
}
