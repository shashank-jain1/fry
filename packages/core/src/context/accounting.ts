import type { LoggedEvent } from "../events.js";
import { type ConversationMessage, type ModelInfo, promptTokens } from "../provider.js";
import { effectiveEvents } from "./view.js";
import { projectConversation } from "../projection.js";

export interface ContextSettings {
  /** Fractions of the usable window. */
  pruneAt: number;
  precomputeAt: number;
  compactAt: number;
  /** Compactions allowed in one session before it hands off to a new one. */
  handoffAfter: number;
  /** Tool output, counted from the newest, that pruning never clears. */
  pruneProtectTokens: number;
  /** A prune pass must free at least this much, unless the cache is cold anyway. */
  pruneMinTokens: number;
  /** Share of the usable window kept verbatim through a compaction. */
  keepTail: number;
  /** "same" reads the cached prefix; "small" uses the cheap model on a cold prompt. */
  summaryModel: "same" | "small";
}

export const DEFAULT_CONTEXT: ContextSettings = {
  pruneAt: 0.5,
  precomputeAt: 0.7,
  compactAt: 0.85,
  handoffAfter: 3,
  pruneProtectTokens: 40_000,
  pruneMinTokens: 20_000,
  keepTail: 0.2,
  summaryModel: "same",
};

const OUTPUT_RESERVE_CAP = 20_000;

/** The part of the context window available for input: the window minus room for the reply. */
export function usableWindow(model: Pick<ModelInfo, "contextWindow" | "maxOutput">): number {
  return Math.max(model.contextWindow - Math.min(model.maxOutput, OUTPUT_RESERVE_CAP), Math.floor(model.contextWindow / 2));
}

/** A rough token count: about four characters per token, which is close enough for thresholds. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function estimateMessageTokens(message: ConversationMessage): number {
  const overhead = 4;
  if (message.role === "user") return overhead + estimateTextTokens(message.text);
  if (message.role === "tool") return overhead + estimateTextTokens(message.content);
  let n = overhead;
  for (const part of message.parts) {
    n += part.type === "toolCall" ? estimateTextTokens(part.name) + estimateTextTokens(JSON.stringify(part.args)) + 8 : estimateTextTokens(part.text);
  }
  return n;
}

export function estimateConversationTokens(messages: readonly ConversationMessage[]): number {
  let n = 0;
  for (const m of messages) n += estimateMessageTokens(m);
  return n;
}

/** Events that change what earlier messages look like, so an exact count from before them no longer holds. */
function rewritesHistory(e: LoggedEvent): boolean {
  return e.type === "context.pruned" || e.type === "context.compacted" || e.type === "conversation.rewound" || e.type === "conversation.restored";
}

/**
 * How many tokens the next request will hold.
 *
 * The provider's own count from the last reply is exact, so it is used whenever nothing has
 * rewritten history since; what was logged after it is estimated. After a prune, compaction
 * or rewind the whole conversation is estimated, plus the fixed cost of the system prompt
 * and tools.
 */
export function contextSize(events: readonly LoggedEvent[], fixedTokens: number, cwd = ""): number {
  let anchor = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (rewritesHistory(e)) break;
    if (e.type === "assistant.message" && promptTokens(e.usage) > 0) {
      anchor = i;
      break;
    }
  }
  if (anchor < 0) return fixedTokens + estimateConversationTokens(projectConversation(effectiveEvents(events, cwd), cwd));
  const last = events[anchor]!;
  const exact = last.type === "assistant.message" ? promptTokens(last.usage) + last.usage.output : 0;
  // Only what came after the reply is new: tool results, steering messages, notes.
  const after = projectConversation(events.slice(anchor + 1), cwd);
  return exact + estimateConversationTokens(after);
}
