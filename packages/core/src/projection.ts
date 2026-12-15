import type { LoggedEvent } from "./events.js";
import { addUsage, type ConversationMessage, promptTokens, type Usage, ZERO_USAGE } from "./provider.js";

/** Render an environment snapshot as the user-role note the model sees. */
export function renderSnapshot(values: Record<string, string>): string {
  const lines = Object.entries(values).map(([k, v]) => `${k}: ${v}`);
  return `<environment>\n${lines.join("\n")}\n</environment>`;
}

/**
 * Rebuild the model-facing conversation from the log. Runs before every model call, so
 * what is sent is always exactly what was recorded.
 *
 * - Environment snapshots ride on the next user message instead of the system prompt,
 *   so a changed date or directory never invalidates the cached prefix.
 * - Failed responses with no content are dropped, and the user turns around them merged.
 */
export function projectConversation(events: readonly LoggedEvent[]): ConversationMessage[] {
  const out: ConversationMessage[] = [];
  let pendingNote: string | undefined;

  for (const event of events) {
    switch (event.type) {
      case "context.snapshot":
        pendingNote = renderSnapshot(event.values);
        break;
      case "user.message": {
        const text = pendingNote ? `${pendingNote}\n\n${event.text}` : event.text;
        pendingNote = undefined;
        const last = out.at(-1);
        if (last?.role === "user") last.text = `${last.text}\n\n${text}`;
        else out.push({ role: "user", text });
        break;
      }
      case "assistant.message": {
        const parts = event.parts.filter((p) => p.text.length > 0 || (p.type === "thinking" && p.redacted));
        if (parts.length === 0) break;
        out.push({ role: "assistant", parts, ...(event.native ? { native: event.native } : {}) });
        break;
      }
      default:
        break;
    }
  }
  return out;
}

export interface SessionStats {
  turns: number;
  total: Usage;
  /** Tokens in the context after the last response: its prompt plus its output. */
  contextTokens: number;
  /** Share of all prompt tokens served from cache, 0..1. */
  cacheHitRate: number;
  model?: string;
}

export function sessionStats(events: readonly LoggedEvent[]): SessionStats {
  let total = ZERO_USAGE;
  let turns = 0;
  let contextTokens = 0;
  let model: string | undefined;
  for (const event of events) {
    if (event.type === "session.started" || event.type === "model.changed") model = event.model;
    if (event.type === "user.message") turns++;
    if (event.type === "assistant.message") {
      total = addUsage(total, event.usage);
      const prompt = promptTokens(event.usage);
      if (prompt > 0) contextTokens = prompt + event.usage.output;
    }
  }
  const prompt = promptTokens(total);
  return { turns, total, contextTokens, cacheHitRate: prompt > 0 ? total.cacheRead / prompt : 0, model };
}

/** The values of the most recent environment snapshot, if any. */
export function lastSnapshot(events: readonly LoggedEvent[]): Record<string, string> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "context.snapshot") return e.values;
  }
  return undefined;
}
