import { cacheIsCold, planPrune } from "./prune.js";
import { estimateConversationTokens } from "./tokens.js";
import { conversationFor } from "./view.js";

export const DEFAULTS = {
  /** Clearing starts when the conversation holds this many tokens. */
  pruneAt: 90_000,
  /** Tool output, counted from the newest, that clearing leaves alone. */
  protectTokens: 40_000,
  /** A pass must free at least this much, unless the cache is cold anyway. */
  minTokens: 20_000,
  cache: "short",
};

/** One session's log, and the upkeep of its context before each model call. */
export class Session {
  events = [];

  constructor(settings = {}, now = Date.now) {
    this.settings = { ...DEFAULTS, ...settings };
    this.now = now;
  }

  record(event) {
    const logged = { ...event, seq: this.events.length + 1, ts: this.now() };
    this.events.push(logged);
    return logged;
  }

  /** How many tokens the conversation holds. */
  get size() {
    return estimateConversationTokens(conversationFor(this.events));
  }

  /** Before each model call: clear old tool output when there is much of it. Returns the event, if any. */
  tidy() {
    if (this.size < this.settings.pruneAt) return undefined;
    const cold = cacheIsCold(this.events, this.now(), this.settings.cache);
    const plan = planPrune(this.events, this.settings);
    if (plan.callIds.length === 0 || (plan.freedTokens < this.settings.minTokens && !cold)) return undefined;
    return this.record({ type: "context.pruned", ...plan, reason: cold ? "cold-cache" : "threshold" });
  }
}
