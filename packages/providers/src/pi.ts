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
  isContextOverflow,
  type Model,
  type Api,
  type MutableModels,
  type Provider,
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
  FailureKind,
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
import { EAGER_PROVIDERS, loadBuiltinProviders } from "./builtins.js";
import { type CustomProviderConfig, customProvider } from "./custom.js";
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

/** One key in a provider's pool. The label is all that is ever shown or logged. */
export interface PoolKey {
  label: string;
  key: string;
}

export interface PiProviderOptions {
  version: string;
  /** Characters per second for the demo model; lower is slower. */
  demoTokensPerSecond?: number;
  /** A stored API key for a provider id. Used only when the environment has no credentials for it. Superseded by `keys`. */
  apiKey?: (provider: string) => string | undefined;
  /** Stored keys for a provider, in the order they were added. The environment's key always comes first. */
  keys?: (provider: string) => PoolKey[];
  /** Custom endpoints (config `providers`, Ollama, the models.dev catalog), by provider id. */
  customProviders?: Record<string, CustomProviderConfig>;
  /** pi-ai's own retries per request; default 3. */
  maxRetries?: number;
  /** HTTP implementation for requests; tests pass a fake. */
  fetch?: typeof fetch;
  now?: () => number;
}

/** How long a key rests after HTTP 429. Keys refused with 401 or 403 rest until restart. */
const RATE_LIMIT_REST_MS = 60_000;
const ROTATE_STATUSES = new Set([401, 403, 429]);

interface PoolEntry {
  label: string;
  /** Undefined: let pi-ai find the environment's credentials. */
  key?: string;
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
  private readonly opts: PiProviderOptions;
  /** Providers whose models carry no price: custom endpoints without a configured cost. */
  private unpriced = new Set<string>();
  private keyless = new Set<string>();
  private allLoaded = false;
  /** `provider\0label` → time the key may be used again. */
  private resting = new Map<string, number>();
  private readonly now: () => number;

  constructor(opts: PiProviderOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.models = createModels({ identity: { userAgent: { custom: `fry/${opts.version}` } } });
    for (const provider of [anthropicProvider(), googleProvider(), openaiProvider(), openrouterProvider()]) this.register(provider);
    this.demo = fauxProvider({
      provider: "demo",
      models: [{ id: "fry-demo", name: "Fry demo (offline)", reasoning: true, contextWindow: 200_000 }],
      tokensPerSecond: opts.demoTokensPerSecond ?? 160,
      tokenSize: { min: 2, max: 6 },
    });
    this.register(this.demo.provider);
    for (const [id, config] of Object.entries(opts.customProviders ?? {})) this.addCustomProvider(id, config);
  }

  /** Add or replace a custom endpoint, e.g. Ollama once detected. */
  addCustomProvider(id: string, config: CustomProviderConfig): void {
    if (config.keyless) this.keyless.add(id);
    else this.keyless.delete(id);
    if (config.models.every((m) => !m.cost)) this.unpriced.add(id);
    else this.unpriced.delete(id);
    this.register(customProvider(id, config));
  }

  /** Every model, from every provider. The first call loads pi-ai's full catalog. */
  listModels(): ModelInfo[] {
    this.loadAll();
    return this.infos;
  }

  /** Provider ids, in catalog order. */
  providerIds(): string[] {
    this.loadAll();
    return this.models.getProviders().map((p) => p.id);
  }

  /** Whether a provider id is registered (pi-ai's, custom or demo). */
  hasProvider(id: string): boolean {
    if (!this.models.getProvider(id)) this.loadAll();
    return this.models.getProvider(id) !== undefined;
  }

  /** A provider's display name. */
  providerName(id: string): string {
    return this.models.getProvider(id)?.name ?? id;
  }

  resolveModel(ref: string): ModelInfo | undefined {
    const wanted = MODEL_ALIASES[ref.toLowerCase()] ?? ref;
    const direct = this.byRefInfo(wanted);
    if (direct) return direct;
    // "provider/model" for a provider not loaded yet.
    const slash = wanted.indexOf("/");
    if (!this.allLoaded && slash > 0 && !this.models.getProvider(wanted.slice(0, slash))) {
      this.loadAll();
      const found = this.byRefInfo(wanted);
      if (found) return found;
    }
    // A bare model id: accept it when one provider serves it, or one of the main providers does.
    let matches = this.infos.filter((m) => m.id === wanted);
    if (matches.length === 0 && !this.allLoaded) {
      this.loadAll();
      matches = this.infos.filter((m) => m.id === wanted);
    }
    if (matches.length === 1) return matches[0];
    const preferred = matches.filter((m) => (EAGER_PROVIDERS as readonly string[]).includes(m.provider));
    return preferred.length === 1 ? preferred[0] : undefined;
  }

  async isConfigured(model: ModelInfo): Promise<boolean> {
    if (model.provider === "demo" || this.keyless.has(model.provider)) return true;
    if (!this.models.getProvider(model.provider)) this.loadAll();
    return (await this.envAuth(model.provider)) === true || this.storedKeys(model.provider).length > 0;
  }

  /** Whether a provider has credentials, and where from: the environment variable, or the labels of stored keys. */
  async credentials(provider: string): Promise<{ configured: boolean; env?: string; stored: string[]; keyless?: boolean }> {
    if (provider === "demo" || this.keyless.has(provider)) return { configured: true, stored: [], keyless: true };
    if (!this.models.getProvider(provider)) this.loadAll();
    const stored = this.storedKeys(provider).map((k) => k.label);
    let env: string | undefined;
    try {
      const auth = await this.models.getAuth(provider);
      if (auth) env = auth.source ?? "environment";
    } catch {
      // Treated as unset.
    }
    return { configured: env !== undefined || stored.length > 0, ...(env ? { env } : {}), stored };
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    const model = this.lookup(request.model);
    if (!model) {
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error: `Unknown model ${request.model.provider}/${request.model.id}` });
      return;
    }
    if (model.provider === "demo") {
      this.queueDemoReply(request);
      yield* this.attempt(model, request, { label: "demo" }, false);
      return;
    }
    if (this.keyless.has(model.provider)) {
      yield* this.attempt(model, request, { label: "none" }, false);
      return;
    }

    // Environment credentials first, then stored keys in the order they were added.
    const pool: PoolEntry[] = [];
    const env = await this.envAuth(model.provider);
    if (env !== false) pool.push({ label: (env === true ? this.envLabel.get(model.provider) : undefined) ?? "environment" });
    for (const k of this.storedKeys(model.provider)) pool.push({ label: k.label, key: k.key });
    if (pool.length === 0) {
      const error = `No API key for ${model.provider}. Set it in the environment or run \`fry auth set ${model.provider}\`.`;
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error, failure: "no_credentials" });
      return;
    }
    const now = this.now();
    let usable = pool.filter((e) => (this.resting.get(restKey(model.provider, e.label)) ?? 0) <= now);
    if (usable.length === 0) {
      // Every key is resting. One that is only rate-limited is still worth a try; refused ones are not.
      const soonest = pool
        .map((e) => ({ e, until: this.resting.get(restKey(model.provider, e.label)) ?? 0 }))
        .filter((x) => Number.isFinite(x.until))
        .sort((a, b) => a.until - b.until)[0];
      if (!soonest) {
        const error = `Every key for ${model.provider} was refused (${pool.map((e) => e.label).join(", ")}). Check them with \`fry auth list\`, then restart Fry.`;
        yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error, failure: "auth" });
        return;
      }
      usable = [soonest.e];
    }

    for (let i = 0; i < usable.length; i++) {
      const entry = usable[i]!;
      const next = usable[i + 1];
      const status = yield* this.attempt(model, request, entry, next !== undefined);
      if (status === undefined) return;
      // The key was refused or rate-limited before any output: rest it and try the next one.
      this.resting.set(restKey(model.provider, entry.label), status === 429 ? this.now() + RATE_LIMIT_REST_MS : Number.POSITIVE_INFINITY);
      if (!next) return;
      yield {
        type: "switch",
        event: { type: "auth.rotated", provider: model.provider, from: entry.label, to: next.label, reason: status === 429 ? "rate-limited" : status === 403 ? "forbidden" : "unauthorized" },
      };
    }
  }

  closeSession(sessionId: string): void {
    this.demoTurns.delete(sessionId);
    cleanupSessionResources(sessionId);
  }

  /**
   * One request with one key. Returns the HTTP status (401, 403 or 429) when the key should be
   * rested and `canRotate` allows another try, without yielding a result; otherwise yields
   * the result (resting the key all the same) and returns undefined.
   */
  private async *attempt(model: Model<Api>, request: StreamRequest, entry: PoolEntry, canRotate: boolean): AsyncGenerator<StreamEvent, number | undefined> {
    const context: Context = {
      systemPrompt: request.system,
      messages: request.messages.map((m) => toPiMessage(m, model)),
      ...(request.tools?.length ? { tools: request.tools.map(toPiTool) } : {}),
    };
    const reasoning = toThinkingLevel(model, request.effort);
    // Our own abort, to drop a refused key at once instead of waiting out pi's retries.
    const rotate = new AbortController();
    const signal = request.signal ? AbortSignal.any([request.signal, rotate.signal]) : rotate.signal;
    let status: number | undefined;
    let rotating = false;
    let stream: AssistantMessageEventStream;
    try {
      stream = this.models.streamSimple(model, context, {
        sessionId: request.sessionId,
        cacheRetention: request.cacheRetention ?? "short",
        maxRetries: this.opts.maxRetries ?? 3,
        ...(entry.key ? { apiKey: entry.key } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        signal,
        onResponse: (response) => {
          status = response.status;
          if (canRotate && ROTATE_STATUSES.has(response.status) && !request.signal?.aborted) {
            rotating = true;
            rotate.abort();
          }
        },
      });
    } catch (error) {
      // pi throws synchronously for some setup failures, such as missing auth.
      yield done({ parts: [], usage: zeroUsage(), stopReason: "error", error: errorText(error) });
      return undefined;
    }

    // Tool calls whose arguments finished streaming. Only these can be given results.
    const completed = new Set<string>();
    let output = false;
    for await (const event of stream) {
      if (event.type === "text_delta") {
        output = true;
        yield { type: "text", delta: event.delta };
      } else if (event.type === "thinking_delta") {
        output = true;
        yield { type: "thinking", delta: event.delta };
      } else if (event.type === "toolcall_start") {
        output = true;
        const block = event.partial.content[event.contentIndex];
        if (block?.type === "toolCall") yield { type: "toolcall.start", id: block.id, name: block.name };
      } else if (event.type === "toolcall_end") {
        output = true;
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
        return undefined;
      } else if (event.type === "error") {
        const failedStatus = status ?? statusIn(event.error.errorMessage);
        if (!output && !request.signal?.aborted && failedStatus !== undefined && ROTATE_STATUSES.has(failedStatus)) {
          if (rotating || canRotate) return failedStatus;
          // The last key: rest it, and let the failure through.
          this.resting.set(restKey(model.provider, entry.label), failedStatus === 429 ? this.now() + RATE_LIMIT_REST_MS : Number.POSITIVE_INFINITY);
        }
        const result = fromPiMessage(event.error, completed);
        if (result.stopReason === "error") {
          const failure = failureOf(event.error, model, failedStatus);
          if (failure) result.failure = failure;
        }
        yield done(result);
        return undefined;
      }
    }
    return undefined;
  }

  private register(provider: Provider): void {
    if (this.models.getProvider(provider.id)) {
      this.infos = this.infos.filter((m) => m.provider !== provider.id);
      for (const ref of [...this.byRef.keys()]) if (ref.startsWith(`${provider.id}/`) && this.byRef.get(ref)?.provider === provider.id) this.byRef.delete(ref);
    }
    this.models.setProvider(provider);
    for (const model of this.models.getModels(provider.id)) {
      const info = toInfo(model, this.unpriced.has(provider.id));
      this.byRef.set(`${info.provider}/${info.id}`, model);
      this.infos.push(info);
    }
  }

  /** Register the rest of pi-ai's providers; custom ones registered earlier keep their ids. */
  private loadAll(): void {
    if (this.allLoaded) return;
    this.allLoaded = true;
    let providers: Provider[];
    try {
      providers = loadBuiltinProviders();
    } catch {
      return;
    }
    for (const provider of providers) if (!this.models.getProvider(provider.id)) this.register(provider);
  }

  private byRefInfo(ref: string): ModelInfo | undefined {
    if (!this.byRef.has(ref)) return undefined;
    return this.infos.find((m) => `${m.provider}/${m.id}` === ref);
  }

  private lookup(info: ModelInfo): Model<Api> | undefined {
    const ref = `${info.provider}/${info.id}`;
    if (!this.byRef.has(ref) && !this.allLoaded) this.loadAll();
    return this.byRef.get(ref);
  }

  private envLabel = new Map<string, string>();

  /** Whether pi finds credentials of its own (environment variables) for a provider; undefined if the check failed. */
  private async envAuth(provider: string): Promise<boolean | undefined> {
    try {
      const auth = await this.models.getAuth(provider);
      if (auth?.source) this.envLabel.set(provider, auth.source);
      return auth !== undefined;
    } catch {
      return undefined;
    }
  }

  private storedKeys(provider: string): PoolKey[] {
    try {
      if (this.opts.keys) return this.opts.keys(provider).filter((k) => k.key);
      const key = this.opts.apiKey?.(provider);
      return key ? [{ label: "saved", key }] : [];
    } catch {
      return [];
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

function toInfo(model: Model<Api>, unpriced = false): ModelInfo {
  const info: ModelInfo = {
    provider: model.provider,
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxOutput: model.maxTokens,
    reasoning: model.reasoning,
    images: model.input.includes("image"),
    cost: {
      input: model.cost.input,
      output: model.cost.output,
      cacheRead: model.cost.cacheRead,
      cacheWrite: model.cost.cacheWrite,
    },
  };
  // No price known: cost stays unset, so usage reports can say so instead of showing a false $0 rate.
  if (unpriced) delete info.cost;
  return info;
}

function restKey(provider: string, label: string): string {
  return `${provider}\u0000${label}`;
}

/** An HTTP status named in an error message, for adapters that do not report responses. */
function statusIn(message: string | undefined): number | undefined {
  const match = /(?<![\d.])(401|403|429)(?![\d.])/.exec(message ?? "");
  return match ? Number(match[1]) : undefined;
}

/** Classify a failed reply for fallback decisions. Undefined leaves it to the error text. */
function failureOf(message: AssistantMessage, model: Model<Api>, status: number | undefined): FailureKind | undefined {
  if (isContextOverflow(message, model.contextWindow)) return "context";
  const text = message.errorMessage ?? "";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return /insufficient_quota|quota|billing|usage limit/i.test(text) ? "quota" : "rate_limit";
  if (status === 529 || /overloaded/i.test(text)) return "overloaded";
  if (status !== undefined && status >= 500) return "server";
  if (status === 408) return "timeout";
  if (status === undefined && /^Provider is not configured|No API key/i.test(text)) return "no_credentials";
  return undefined;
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
    // Images (live mode's frames) go only to a model that reads them; the text already says one was taken.
    const images = model.input.includes("image") ? (message.images ?? []).map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType })) : [];
    return {
      role: "toolResult",
      toolCallId: message.callId,
      toolName: message.name,
      content: [{ type: "text", text: message.content }, ...images],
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
