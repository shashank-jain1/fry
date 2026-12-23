/**
 * What the model is shown of a session: its events after rewinds, summaries and clearing, as the
 * messages of a conversation. See docs/context.md.
 */

/** What a cleared tool result looks like to the model. */
export function prunedPlaceholder(callId, length) {
  return `[Output cleared to save context (${length} characters). Use session_search with call id "${callId}" to get it back.]`;
}

/**
 * Apply rewinds: a `conversation.rewound` event hides everything after its `toSeq` and
 * before itself; a `conversation.restored` event shows that range again.
 */
export function visibleEvents(events) {
  const hidden = new Map();
  for (const e of events) {
    if (e.type === "conversation.rewound") hidden.set(e.seq, [e.toSeq, e.seq]);
    else if (e.type === "conversation.restored") hidden.delete(e.rewindSeq);
  }
  if (hidden.size === 0) return [...events];
  const ranges = [...hidden.values()];
  return events.filter((e) => !ranges.some(([from, to]) => e.seq > from && e.seq < to));
}

/** The summary in force, if any: the last one that has not been rewound. */
export function activeCompaction(visible) {
  for (let i = visible.length - 1; i >= 0; i--) {
    if (visible[i].type === "context.compacted") return visible[i];
  }
  return undefined;
}

/** Ids of every tool call whose output has been cleared. */
export function prunedCalls(visible) {
  const ids = new Set();
  for (const e of visible) if (e.type === "context.pruned") for (const id of e.callIds) ids.add(id);
  return ids;
}

/**
 * The events the model's view is built from:
 * - events before the kept tail of the active summary are replaced by one user message holding it
 * - cleared tool results carry a placeholder instead of their output
 */
export function effectiveEvents(events) {
  const visible = visibleEvents(events);
  const compaction = activeCompaction(visible);
  const pruned = prunedCalls(visible);
  const out = [];
  if (compaction) {
    out.push({ type: "user.message", text: `<conversation-summary>\n${compaction.summary.trim()}\n</conversation-summary>`, seq: compaction.seq, ts: compaction.ts });
  }
  for (const e of visible) {
    if (compaction && e.seq < compaction.firstKeptSeq) continue;
    if (e.type === "tool.result" && pruned.has(e.callId)) out.push({ ...e, content: prunedPlaceholder(e.callId, e.content.length) });
    else out.push(e);
  }
  return out;
}

/** The conversation to send for a session. */
export function conversationFor(events) {
  const out = [];
  for (const event of effectiveEvents(events)) {
    if (event.type === "user.message") {
      const last = out.at(-1);
      if (last?.role === "user") last.text = `${last.text}\n\n${event.text}`;
      else out.push({ role: "user", text: event.text });
    } else if (event.type === "assistant.message") {
      const parts = event.parts.filter((p) => p.type === "toolCall" || p.text.length > 0);
      if (parts.length > 0) out.push({ role: "assistant", parts });
    } else if (event.type === "tool.result") {
      out.push({ role: "tool", callId: event.callId, name: event.name, content: event.content, isError: event.isError });
    }
  }
  return out;
}
