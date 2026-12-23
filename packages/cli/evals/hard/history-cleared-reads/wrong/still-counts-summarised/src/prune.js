import { estimateTextTokens } from "./tokens.js";
import { activeCompaction, prunedCalls, prunedPlaceholder, visibleEvents } from "./view.js";

/** Results shorter than this are not worth a placeholder. */
const MIN_CHARS = 1000;

/**
 * Choose which tool results to clear. Old output goes first; the newest `protectTokens` of tool
 * output stays, except reads that a later read of the whole file made redundant.
 * `protectAll: false` gives up that protection, for a model that refuses the conversation as too long.
 * Pure: the caller decides whether the saving justifies the cache miss that clearing causes.
 */
export function planPrune(events, { protectTokens }, protectAll = true) {
  const visible = visibleEvents(events);
  const already = prunedCalls(visible);

  const compaction = activeCompaction(visible);
  const shown = compaction ? visible.filter((e) => e.seq >= compaction.firstKeptSeq) : visible;
  const results = visible.filter((e) => e.type === "tool.result" && !already.has(e.callId));

  // Which path each read call was for, and whether it asked for the whole file.
  const reads = new Map();
  for (const e of shown) {
    if (e.type !== "assistant.message") continue;
    for (const p of e.parts) {
      if (p.type !== "toolCall" || p.name !== "read" || typeof p.args.path !== "string") continue;
      reads.set(p.id, { path: p.args.path, whole: p.args.offset === undefined && p.args.limit === undefined });
    }
  }
  // From the newest: once a result holds the whole file, every earlier read of it is redundant.
  const redundant = new Set();
  const held = new Set();
  for (const e of results.toReversed()) {
    const read = e.isError ? undefined : reads.get(e.callId);
    if (!read) continue;
    if (held.has(read.path)) redundant.add(e.callId);
    else if (read.whole) held.add(read.path);
  }

  const callIds = [];
  let freedTokens = 0;
  let protectedTokens = 0;
  for (const e of results.toReversed()) {
    const tokens = estimateTextTokens(e.content);
    if (protectAll && protectedTokens < protectTokens && !redundant.has(e.callId)) {
      protectedTokens += tokens;
      continue;
    }
    if (e.content.length < MIN_CHARS) continue;
    callIds.push(e.callId);
    freedTokens += tokens - estimateTextTokens(prunedPlaceholder(e.callId, e.content.length));
  }
  return { callIds: callIds.reverse(), freedTokens };
}

/** Lifetime of the provider's prompt cache for a retention setting, in milliseconds. */
export function cacheLifetimeMs(retention) {
  if (retention === "none") return 0;
  return retention === "long" ? 60 * 60_000 : 5 * 60_000;
}

/** True when the next request will miss the cache whatever we do, so rewriting history is free. */
export function cacheIsCold(events, now, retention) {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === "assistant.message" || e.type === "context.compacted") return now - e.ts > cacheLifetimeMs(retention);
  }
  return false;
}
