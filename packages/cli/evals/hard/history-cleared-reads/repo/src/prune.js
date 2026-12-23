import { estimateTextTokens } from "./tokens.js";
import { prunedCalls, visibleEvents } from "./view.js";

/** Results shorter than this are not worth a placeholder. */
const MIN_CHARS = 1000;

/**
 * Choose which tool results to clear. Old output goes first; the newest `protectTokens` of tool
 * output stays, except reads that a later read of the same file made redundant.
 * `protectAll: false` gives up that protection, for a model that refuses the conversation as too long.
 * Pure: the caller decides whether the saving justifies the cache miss that clearing causes.
 */
export function planPrune(events, { protectTokens }, protectAll = true) {
  const visible = visibleEvents(events);
  const already = prunedCalls(visible);

  // The last read of each file is the one that counts.
  const pathOf = new Map();
  const lastRead = new Map();
  for (const e of visible) {
    if (e.type !== "assistant.message") continue;
    for (const p of e.parts) {
      if (p.type !== "toolCall" || p.name !== "read" || typeof p.args.path !== "string") continue;
      pathOf.set(p.id, p.args.path);
      lastRead.set(p.args.path, p.id);
    }
  }
  const redundant = (callId) => pathOf.has(callId) && lastRead.get(pathOf.get(callId)) !== callId;

  const callIds = [];
  let freedTokens = 0;
  let protectedTokens = 0;
  for (const e of visible.toReversed()) {
    if (e.type !== "tool.result" || already.has(e.callId)) continue;
    const tokens = estimateTextTokens(e.content);
    if (protectAll && protectedTokens < protectTokens && !redundant(e.callId)) {
      protectedTokens += tokens;
      continue;
    }
    if (e.content.length < MIN_CHARS) continue;
    callIds.push(e.callId);
    freedTokens += tokens;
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
