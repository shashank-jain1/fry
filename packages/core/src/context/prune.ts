import type { LoggedEvent } from "../events.js";
import { type ContextSettings, estimateTextTokens } from "./accounting.js";
import { activeCompaction, prunedCalls, prunedPlaceholder, visibleEvents } from "./view.js";

/** Results shorter than this are not worth a placeholder. */
const MIN_CHARS = 1000;

export interface PrunePlan {
  callIds: string[];
  freedTokens: number;
}

/**
 * Choose which tool results to clear. Old output goes first; the newest
 * `pruneProtectTokens` of tool output stays, except reads that a later full read of the
 * same file made redundant. Pure: the caller decides whether the saving justifies the
 * cache miss that clearing causes.
 */
export function planPrune(events: readonly LoggedEvent[], settings: Pick<ContextSettings, "pruneProtectTokens">, protectAll = true): PrunePlan {
  const visible = visibleEvents(events);
  const compaction = activeCompaction(visible);
  const already = prunedCalls(visible);
  const live = compaction ? visible.filter((e) => e.seq >= compaction.firstKeptSeq) : visible;

  // Which path each read call was for, and whether it read the whole file.
  const reads = new Map<string, { path: string; whole: boolean }>();
  for (const e of live) {
    if (e.type !== "assistant.message") continue;
    for (const p of e.parts) {
      if (p.type === "toolCall" && p.name === "read" && typeof p.args.path === "string") {
        reads.set(p.id, { path: p.args.path, whole: p.args.offset === undefined && p.args.limit === undefined });
      }
    }
  }

  const results = live.filter((e) => e.type === "tool.result");
  const superseded = new Set<string>();
  const latestWhole = new Map<string, string>();
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i]!;
    if (r.type !== "tool.result" || r.isError) continue;
    const read = reads.get(r.callId);
    if (!read) continue;
    if (latestWhole.has(read.path)) superseded.add(r.callId);
    else if (read.whole) latestWhole.set(read.path, r.callId);
  }

  const callIds: string[] = [];
  let freed = 0;
  let protectedTokens = 0;
  for (let i = results.length - 1; i >= 0; i--) {
    const r = results[i]!;
    if (r.type !== "tool.result" || already.has(r.callId)) continue;
    const tokens = estimateTextTokens(r.content);
    const inWindow = protectAll && protectedTokens < settings.pruneProtectTokens;
    if (inWindow && !superseded.has(r.callId)) {
      protectedTokens += tokens;
      continue;
    }
    if (r.content.length < MIN_CHARS) continue;
    const saving = tokens - estimateTextTokens(prunedPlaceholder(r.callId, r.content.length));
    if (saving <= 0) continue;
    callIds.push(r.callId);
    freed += saving;
  }
  return { callIds: callIds.reverse(), freedTokens: freed };
}

/** Lifetime of the provider's prompt cache for a retention setting, in milliseconds. */
export function cacheLifetimeMs(retention: "short" | "long" | "none" | undefined): number {
  if (retention === "none") return 0;
  return retention === "long" ? 60 * 60_000 : 5 * 60_000;
}

/** True when the next request will miss the cache whatever we do, so rewriting history is free. */
export function cacheIsCold(events: readonly LoggedEvent[], now: number, retention: "short" | "long" | "none" | undefined): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "assistant.message" || e.type === "context.compacted") return now - e.ts > cacheLifetimeMs(retention);
  }
  return false;
}
