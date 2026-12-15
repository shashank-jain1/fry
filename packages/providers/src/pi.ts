import {
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Context,
  cleanupSessionResources,
  clampThinkingLevel,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type JsonObject,
  type Message,
  type Model,
  type Api,
  type MutableModels,
  type ThinkingLevel,
  type Tool,
  type ToolCall,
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
  ToolCallPart,
  ToolSchema,
  Usage,
} from "@fry/core";
import { demoStep } from "./demo.js";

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
  /** A stored API key for a provider id. Used only when the environment has no credentials for it. */
  apiKey?: (provider: string) => string | undefined;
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
  private storedKey: PiProviderOptions["apiKey"];

  constructor(opts: PiProviderOptions) {
    this.storedKey = opts.apiKey;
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
    return (await this.envAuth(model.provider)) === true || this.stored(model.provider) !== undefined;
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    const model = this.byRef.get(`${request.model.provider}/${request.model.id}`);
    if (!model) {
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error: `Unknown model ${request.model.provider}/${request.model.id}` });
      return;
    }

    // Environment credentials win; a stored key is passed only when pi finds none of its own.
    let apiKey: string | undefined;
    if (model.provider === "demo") {
      this.queueDemoReply(request);
    } else {
      const env = await this.envAuth(model.provider);
      if (env !== true) apiKey = this.stored(model.provider);
      if (env === false && apiKey === undefined) {
        const error = `No API key for ${model.provider}. Set it in the environment or run \`fry auth set ${model.provider}\`.`;
        yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error });
        return;
      }
    }

    const context: Context = {
      systemPrompt: request.system,
      messages: request.messages.map((m) => toPiMessage(m, model)),
      ...(request.tools?.length ? { tools: request.tools.map(toPiTool) } : {}),
    };
    const reasoning = toThinkingLevel(model, request.effort);
    let stream: AssistantMessageEventStream;
    try {
      stream = this.models.streamSimple(model, context, {
        sessionId: request.sessionId,
        cacheRetention: request.cacheRetention ?? "short",
        maxRetries: 3,
        ...(apiKey ? { apiKey } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      });
    } catch (error) {
      // pi throws synchronously for some setup failures, such as missing auth.
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error: errorText(error) });
      return;
    }

    // Tool calls whose arguments finished streaming. Only these can be given results.
    const completed = new Set<string>();
    for await (const event of stream) {
      if (event.type === "text_delta") yield { type: "text", delta: event.delta };
      else if (event.type === "thinking_delta") yield { type: "thinking", delta: event.delta };
      else if (event.type === "toolcall_start") {
        const block = event.partial.content[event.contentIndex];
        if (block?.type === "toolCall") yield { type: "toolcall.start", id: block.id, name: block.name };
      } else if (event.type === "toolcall_end") {
        if (completed.has(event.toolCall.id)) continue;
        completed.add(event.toolCall.id);
        yield { type: "toolcall", call: toToolCallPart(event.toolCall) };
      } else if (event.type === "done") {
        // Every call in a finished reply is announced before it ends, even if an adapter skipped toolcall_end.
        for (const block of event.message.content) {
          if (block.type !== "toolCall" || completed.has(block.id)) continue;
          completed.add(block.id);
          yield { type: "toolcall", call: toToolCallPart(block) };
        }
        yield done(fromPiMessage(event.message, completed));
      } else if (event.type === "error") yield done(fromPiMessage(event.error, completed));
    }
  }

  closeSession(sessionId: string): void {
    this.demoTurns.delete(sessionId);
    cleanupSessionResources(sessionId);
  }

  /** Whether pi finds credentials of its own (environment variables) for a provider; undefined if the check failed. */
  private async envAuth(provider: string): Promise<boolean | undefined> {
    try {
      return (await this.models.getAuth(provider)) !== undefined;
    } catch {
      return undefined;
    }
  }

  private stored(provider: string): string | undefined {
    try {
      return this.storedKey?.(provider) || undefined;
    } catch {
      return undefined;
    }
  }

  private queueDemoReply(request: StreamRequest): void {
    // A turn starts with a user message; tool steps within it keep the turn number.
    const previous = this.demoTurns.get(request.sessionId);
    const turn =
      previous === undefined
        ? request.messages.filter((m) => m.role === "user").length
        : previous + (request.messages.at(-1)?.role === "user" ? 1 : 0);
    this.demoTurns.set(request.sessionId, turn);
    const reply = demoStep(request.messages, turn);
    const calls = reply.calls ?? [];
    this.demo.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking(reply.thinking),
          ...(reply.text ? [fauxText(reply.text)] : []),
          ...calls.map((c) => fauxToolCall(c.name, c.args as JsonObject)),
        ],
        { stopReason: calls.length > 0 ? "toolUse" : "stop" },
      ),
    ]);
  }
}

function done(result: StreamResult): StreamEvent {
  return { type: "done", result };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function toPiTool(tool: ToolSchema): Tool {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

function toPiMessage(message: ConversationMessage, model: Model<Api>): Message {
  if (message.role === "user") return { role: "user", content: message.text, timestamp: 0 };
  if (message.role === "tool") {
    return {
      role: "toolResult",
      toolCallId: message.callId,
      toolName: message.name,
      content: [{ type: "text", text: message.content }],
      isError: message.isError,
      timestamp: 0,
    };
  }
  if (message.native?.adapter === ADAPTER) return message.native.data as AssistantMessage;
  // No native copy (another backend, or an interrupted reply): send the visible text and the
  // tool calls, so every tool result still has its call. Thinking without its provider
  // signature cannot be replayed.
  const text = message.parts.filter((p) => p.type === "text").map((p) => p.text).join("");
  const calls: ToolCall[] = message.parts
    .filter((p) => p.type === "toolCall")
    .map((p) => ({ type: "toolCall", id: p.id, name: p.name, arguments: p.args as JsonObject }));
  return {
    role: "assistant",
    content: [...(text || calls.length === 0 ? [{ type: "text" as const, text }] : []), ...calls],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: calls.length > 0 ? "toolUse" : "stop",
    timestamp: 0,
  };
}

type Block = AssistantMessage["content"][number];

/**
 * `completed` holds the ids of tool calls whose arguments finished streaming. A call that
 * never finished cannot be run or answered, so it is dropped from failed replies.
 */
function fromPiMessage(message: AssistantMessage, completed: ReadonlySet<string>): StreamResult {
  const stopReason = toStopReason(message.stopReason);
  let blocks: Block[] = message.content;
  let native: AssistantMessage | undefined;
  if (stopReason === "stop" || stopReason === "length" || stopReason === "toolUse") {
    native = message;
  } else {
    blocks = blocks.filter((b) => b.type !== "toolCall" || completed.has(b.id));
    if (stopReason === "aborted") {
      // Keep an interrupted reply natively when what is left can be sent back as is: text,
      // signed thinking, and finished tool calls. pi skips aborted messages on replay, so the
      // copy is marked as a normal reply.
      const kept = blocks.filter(replayable);
      if (kept.some((b) => b.type !== "thinking")) {
        blocks = kept;
        native = { ...message, content: kept, stopReason: kept.some((b) => b.type === "toolCall") ? "toolUse" : "stop" };
      }
    }
  }
  return {
    parts: blocks.map(toPart),
    ...(native ? { native: { adapter: ADAPTER, data: native } } : {}),
    usage: toUsage(message.usage),
    stopReason,
    ...(message.errorMessage && stopReason === "error" ? { error: message.errorMessage } : {}),
  };
}

function replayable(block: Block): boolean {
  if (block.type === "text") return block.text.length > 0;
  if (block.type === "thinking") return Boolean(block.redacted || block.thinkingSignature);
  return true;
}

function toPart(block: Block): Part {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "thinking") return { type: "thinking", text: block.thinking, ...(block.redacted ? { redacted: true } : {}) };
  return toToolCallPart(block);
}

function toToolCallPart(call: ToolCall): ToolCallPart {
  return { type: "toolCall", id: call.id, name: call.name, args: call.arguments, ...(call.argumentsError ? { argsError: call.argumentsError } : {}) };
}

function toStopReason(reason: AssistantMessage["stopReason"]): StopReason {
  switch (reason) {
    case "length":
      return "length";
    case "toolUse":
      return "toolUse";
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
