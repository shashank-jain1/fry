import { createHash } from "node:crypto";
import type { EventOf, LoggedEvent } from "../events.js";
import { projectConversation } from "../projection.js";
import { promptTokens, type ToolSchema } from "../provider.js";
import { cacheLifetimeMs } from "./prune.js";
import { effectiveEvents } from "./view.js";

export function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** Fingerprint of the fixed part of a request, stored with each reply. */
export function requestFingerprint(system: string, tools: ToolSchema[]): { system: string; tools: string } {
  return { system: shortHash(system), tools: shortHash(JSON.stringify(tools)) };
}

export interface CacheReport {
  /** "hit" when the last reply read most of the previous request from cache. */
  status: "hit" | "miss" | "first" | "unsupported" | "none";
  /** One sentence for the user. */
  reason: string;
  cacheRead?: number;
  expected?: number;
}

/**
 * Why the last reply did or did not read the previous request from cache. Requests are
 * rebuilt from the log, so both can be reconstructed and compared without storing either.
 */
export function explainLastMiss(
  events: readonly LoggedEvent[],
  retention: "short" | "long" | "none" | undefined,
  cwd = "",
): CacheReport {
  const replies = events.filter((e): e is EventOf<"assistant.message"> => e.type === "assistant.message" && promptTokens(e.usage) > 0);
  const last = replies.at(-1);
  if (!last) return { status: "none", reason: "No model replies yet." };
  const prev = replies.at(-2);
  if (!prev) return { status: "first", reason: "This is the first request of the session, so nothing could be cached yet." };
  if (replies.every((r) => r.usage.cacheRead === 0 && r.usage.cacheWrite === 0)) {
    return { status: "unsupported", reason: "This provider has not reported any cache use, so caching may not be available for this model." };
  }
  const expected = promptTokens(prev.usage);
  const cacheRead = last.usage.cacheRead;
  if (cacheRead >= expected * 0.5) {
    return { status: "hit", reason: `The last request read ${cacheRead} of about ${expected} earlier tokens from cache.`, cacheRead, expected };
  }
  const miss = (reason: string): CacheReport => ({ status: "miss", reason, cacheRead, expected });

  if (last.model !== prev.model) return miss(`The model changed from ${prev.model} to ${last.model}; each model has its own cache.`);
  if (last.request && prev.request) {
    if (last.request.system !== prev.request.system) return miss("The system prompt changed between the two requests.");
    if (last.request.tools !== prev.request.tools) return miss("The tool list changed between the two requests.");
  }
  const between = events.filter((e) => e.seq > prev.seq && e.seq < last.seq);
  if (between.some((e) => e.type === "context.compacted")) return miss("The conversation was compacted, which replaces the cached history with a summary.");
  if (between.some((e) => e.type === "context.pruned")) return miss("Old tool output was cleared to save context, which changes earlier messages.");
  if (between.some((e) => e.type === "conversation.rewound" || e.type === "conversation.restored")) {
    return miss("The conversation was rewound, so the history sent differs from the cached one.");
  }
  const started = last.ts - last.durationMs;
  const gap = started - prev.ts;
  if (gap > cacheLifetimeMs(retention)) {
    return miss(`${Math.round(gap / 60_000)} minutes passed between the requests, longer than the cache lifetime of ${Math.round(cacheLifetimeMs(retention) / 60_000)} minutes.`);
  }
  // Rebuild both requests and find the first message that differs.
  const before = projectConversation(effectiveEvents(events.filter((e) => e.seq < prev.seq), cwd), cwd);
  const after = projectConversation(effectiveEvents(events.filter((e) => e.seq < last.seq), cwd), cwd);
  for (let i = 0; i < before.length; i++) {
    const a = JSON.stringify(before[i]);
    const b = JSON.stringify(after[i]);
    if (a !== b) {
      // The last message of the earlier request gains appended notes when it is extended; that is expected.
      if (i === before.length - 1 && b?.startsWith(a.slice(0, -2))) continue;
      return miss(`Message ${i + 1} (${before[i]!.role}) differs between the two requests.`);
    }
  }
  return miss("The requests match, so the provider dropped the cache entry (load, eviction or a different server).");
}
