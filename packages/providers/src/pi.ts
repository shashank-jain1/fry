import {
  type AssistantMessage,
  type Context,
  cleanupSessionResources,
  clampThinkingLevel,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  type Message,
  type Model,
  type Api,
  type MutableModels,
  type ThinkingLevel,
} from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type {
  ConversationMessage,
  ModelInfo,
  ModelProvider,
  Part,
  StopReason,
  StreamEvent,
  StreamRequest,
  StreamResult,
  Usage,
} from "@fry/core";
import { demoReply } from "./demo.js";

const ADAPTER = "pi-ai";

/** Short names for the models people reach for most. */
export const MODEL_ALIASES: Record<string, string> = {
  sonnet: "anthropic/claude-sonnet-5-5",
  opus: "anthropic/claude-opus-5-5",
  haiku: "anthropic/claude-haiku-5-5",
  fable: "anthropic/claude-fable-5-2",
  gemini: "google/gemini-3.8-flash",
  flash: "google/gemini-3.8-flash",
  demo: "demo/fry-demo",
};

/** Tried in order when no model is configured; the first with credentials wins. */
export const DEFAULT_MODEL_ORDER = [
  "anthropic/claude-sonnet-5-5",
  "google/gemini-3.8-flash",
  "openai/gpt-5.5",
  "openrouter/anthropic/claude-sonnet-5.5",
];

export interface PiProviderOptions {
  version: string;
  /** Characters per second for the demo model; lower is slower. */
  demoTokensPerSecond?: number;
}

/**
 * Model access through pi-ai: one wire implementation per API, prompt caching keyed by
 * session, unified thinking levels, and usage with cache reads and writes split out.
 */
export class PiProvider implements ModelProvider {
  private models: MutableModels;
  private demo: ReturnType<typeof fauxProvider>;
  private byRef = new Map<string, Model<Api>>();
  private infos: ModelInfo[] = [];
  private demoTurns = new Map<string, number>();

  constructor(opts: PiProviderOptions) {
    this.models = createModels({ identity: { userAgent: { custom: `fry/${opts.version}` } } });
    for (const provider of [anthropicProvider(), googleProvider(), openaiProvider(), openrouterProvider()]) {
      this.models.setProvider(provider);
    }
    this.demo = fauxProvider({
      provider: "demo",
      models: [{ id: "fry-demo", name: "Fry demo (offline)", reasoning: true, contextWindow: 200_000 }],
      tokensPerSecond: opts.demoTokensPerSecond ?? 160,
      tokenSize: { min: 2, max: 6 },
    });
    this.models.setProvider(this.demo.provider);

    for (const model of this.models.getModels()) {
      const info = toInfo(model);
      this.byRef.set(`${info.provider}/${info.id}`, model);
      this.infos.push(info);
    }
  }

  listModels(): ModelInfo[] {
    return this.infos;
  }

  resolveModel(ref: string): ModelInfo | undefined {
    const wanted = MODEL_ALIASES[ref.toLowerCase()] ?? ref;
    if (this.byRef.has(wanted)) return this.infos.find((m) => `${m.provider}/${m.id}` === wanted);
    // A bare model id: accept it when exactly one provider serves it.
    const matches = this.infos.filter((m) => m.id === wanted);
    return matches.length === 1 ? matches[0] : undefined;
  }

  async isConfigured(model: ModelInfo): Promise<boolean> {
    if (model.provider === "demo") return true;
    try {
      return (await this.models.getAuth(model.provider)) !== undefined;
    } catch {
      return false;
    }
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    const model = this.byRef.get(`${request.model.provider}/${request.model.id}`);
    if (!model) {
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error: `Unknown model ${request.model.provider}/${request.model.id}` });
      return;
    }
    if (model.provider === "demo") this.queueDemoReply(request);

    const context: Context = {
      systemPrompt: request.system,
      messages: request.messages.map((m) => toPiMessage(m, model)),
    };
    const reasoning = toThinkingLevel(model, request.effort);
    const stream = this.models.streamSimple(model, context, {
      sessionId: request.sessionId,
      cacheRetention: request.cacheRetention ?? "short",
      ...(reasoning ? { reasoning } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });

    for await (const event of stream) {
      if (event.type === "text_delta") yield { type: "text", delta: event.delta };
      else if (event.type === "thinking_delta") yield { type: "thinking", delta: event.delta };
      else if (event.type === "done") yield done(fromPiMessage(event.message));
      else if (event.type === "error") yield done(fromPiMessage(event.error));
    }
  }

  closeSession(sessionId: string): void {
    this.demoTurns.delete(sessionId);
    cleanupSessionResources(sessionId);
  }

  private queueDemoReply(request: StreamRequest): void {
    const turn = (this.demoTurns.get(request.sessionId) ?? request.messages.filter((m) => m.role === "user").length - 1) + 1;
    this.demoTurns.set(request.sessionId, turn);
    const last = request.messages.findLast((m) => m.role === "user");
    const reply = demoReply(last?.role === "user" ? last.text : "", turn);
    this.demo.setResponses([fauxAssistantMessage([fauxThinking(reply.thinking), fauxText(reply.text)])]);
  }
}

function done(result: StreamResult): StreamEvent {
  return { type: "done", result };
}

function toInfo(model: Model<Api>): ModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxOutput: model.maxTokens,
    reasoning: model.reasoning,
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  };
}

function toThinkingLevel(model: Model<Api>, effort: StreamRequest["effort"]): ThinkingLevel | undefined {
  if (!effort || effort === "off" || !model.reasoning) return undefined;
  const clamped = clampThinkingLevel(model, effort);
  return clamped === "off" ? undefined : clamped;
}

function toPiMessage(message: ConversationMessage, model: Model<Api>): Message {
  if (message.role === "user") return { role: "user", content: message.text, timestamp: 0 };
  if (message.native?.adapter === ADAPTER) return message.native.data as AssistantMessage;
  // No native copy (another backend, or an interrupted reply): send the visible text only.
  // Thinking without its provider signature cannot be replayed.
  const text = message.parts.filter((p) => p.type === "text").map((p) => p.text).join("");
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: 0,
  };
}

function fromPiMessage(message: AssistantMessage): StreamResult {
  const parts: Part[] = [];
  for (const block of message.content) {
    if (block.type === "text") parts.push({ type: "text", text: block.text });
    else if (block.type === "thinking") parts.push({ type: "thinking", text: block.thinking, ...(block.redacted ? { redacted: true } : {}) });
  }
  const stopReason = toStopReason(message.stopReason);
  const complete = stopReason === "stop" || stopReason === "length";
  return {
    parts,
    // Only complete replies are replayed natively; partial ones may carry unsigned thinking.
    ...(complete ? { native: { adapter: ADAPTER, data: message } } : {}),
    usage: toUsage(message.usage),
    stopReason,
    ...(message.errorMessage && stopReason === "error" ? { error: message.errorMessage } : {}),
  };
}

function toStopReason(reason: AssistantMessage["stopReason"]): StopReason {
  switch (reason) {
    case "length":
      return "length";
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    default:
      return "stop";
  }
}

function toUsage(u: AssistantMessage["usage"]): Usage {
  return { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost.total };
}

function zeroUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}
