import type { ConversationMessage, ModelInfo, ModelProvider, Part, StreamEvent, StreamRequest, Usage } from "../src/index.js";

export const SIM_MODEL: ModelInfo = {
  provider: "sim",
  id: "cache-sim",
  name: "Cache simulator",
  contextWindow: 60_000,
  maxOutput: 4_000,
  reasoning: false,
  cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
};

export interface SimReply {
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  /** Fail with this provider error instead of replying. */
  error?: string;
}

const tokens = (s: string) => Math.ceil(s.length / 4);

/**
 * A provider that simulates prompt caching: a request reads from cache the longest prefix
 * it shares with the previous request of the same session (system, tools, then whole
 * messages), as Anthropic's cache does. It answers summary requests by itself, and fails
 * like a real provider when a request is larger than the context window.
 */
export class SimProvider implements ModelProvider {
  readonly requests: StreamRequest[] = [];
  readonly usages: Usage[] = [];
  private previous = new Map<string, string[]>();
  private seq = 0;
  summaries = 0;

  constructor(
    private readonly next: (request: StreamRequest, index: number) => SimReply,
    private readonly model: ModelInfo = SIM_MODEL,
  ) {}

  listModels(): ModelInfo[] {
    return [this.model];
  }
  resolveModel(): ModelInfo | undefined {
    return this.model;
  }
  async isConfigured(): Promise<boolean> {
    return true;
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    this.requests.push(structuredClone({ ...request, signal: undefined }));
    const blocks = [JSON.stringify(request.tools ?? []), request.system, ...request.messages.map((m) => JSON.stringify(m))];
    const total = blocks.reduce((n, b) => n + tokens(b), 0);
    const prev = this.previous.get(request.sessionId) ?? this.previous.get("__last") ?? [];
    let cached = 0;
    for (let i = 0; i < Math.min(prev.length, blocks.length); i++) {
      // The last message of the earlier request may have been extended; only whole blocks count.
      if (prev[i] !== blocks[i]) break;
      cached += tokens(blocks[i]!);
    }
    this.previous.set(request.sessionId, blocks);
    this.previous.set("__last", blocks);

    const isSummary = lastUserText(request.messages).includes("<context-management>");
    const reply: SimReply = isSummary ? { text: summaryText(++this.summaries) } : this.next(request, this.seq++);
    if (total > this.model.contextWindow - Math.min(this.model.maxOutput, 20_000)) {
      yield { type: "done", result: { parts: [], usage: zero(), stopReason: "error", error: `prompt is too long: ${total} tokens > limit` } };
      return;
    }
    if (reply.error) {
      yield { type: "done", result: { parts: [], usage: zero(), stopReason: "error", error: reply.error } };
      return;
    }
    const parts: Part[] = [];
    if (reply.text) {
      parts.push({ type: "text", text: reply.text });
      yield { type: "text", delta: reply.text };
    }
    for (const call of reply.calls ?? []) {
      const part = { type: "toolCall" as const, id: `c${this.requests.length}_${parts.length}`, name: call.name, args: call.args };
      parts.push(part);
      yield { type: "toolcall", call: part };
    }
    const output = tokens(JSON.stringify(parts));
    const usage: Usage = {
      input: total - cached,
      cacheRead: cached,
      cacheWrite: 0,
      output,
      cost: ((total - cached) * 3 + cached * 0.3 + output * 15) / 1e6,
    };
    this.usages.push(usage);
    yield { type: "done", result: { parts, usage, stopReason: (reply.calls?.length ?? 0) > 0 ? "toolUse" : "stop", native: { adapter: "sim", data: { n: this.requests.length } } } };
  }
}

function lastUserText(messages: ConversationMessage[]): string {
  const last = messages.at(-1);
  return last?.role === "user" ? last.text : "";
}

function zero(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export function summaryText(n: number): string {
  return [
    `## Objective\nKeep improving the sample project (summary ${n}).`,
    "## Requirements\nUse tabs.",
    "## Decisions\nKeep the API stable.",
    "## Work state\nFiles a.txt and b.txt were read.",
    "## Next move\nRead the next file.",
    "## Relevant files\n- a.txt",
    "## Open questions\nNone",
  ].join("\n\n");
}

/** True when every tool call in a request has exactly one result right after its message. */
export function wellFormed(messages: ConversationMessage[]): boolean {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "tool") {
      // A result must answer a call in the nearest preceding assistant message.
      let j = i - 1;
      while (j >= 0 && messages[j]!.role === "tool") j--;
      const owner = messages[j];
      if (owner?.role !== "assistant" || !owner.parts.some((p) => p.type === "toolCall" && p.id === m.callId)) return false;
    }
    if (m.role === "assistant") {
      const ids = m.parts.flatMap((p) => (p.type === "toolCall" ? [p.id] : []));
      const results = new Set<string>();
      for (let k = i + 1; k < messages.length && messages[k]!.role === "tool"; k++) {
        const r = messages[k]!;
        if (r.role === "tool") results.add(r.callId);
      }
      if (ids.some((id) => !results.has(id)) && i !== messages.length - 1) return false;
    }
  }
  return true;
}
