/**
 * The narrow interface between Fry's core and any model backend.
 *
 * Core never imports a vendor SDK. A provider turns a neutral conversation into a
 * stream of deltas and one final result, and reports usage in a common shape.
 */

export type Effort = "off" | "low" | "medium" | "high" | "max";

export interface ModelInfo {
  /** Provider id, e.g. "anthropic", "google", "demo". */
  provider: string;
  /** Model id within the provider, e.g. "claude-sonnet-5-5". */
  id: string;
  name: string;
  contextWindow: number;
  maxOutput: number;
  reasoning: boolean;
  /** USD per million tokens, when known. */
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
}

export function modelRef(model: Pick<ModelInfo, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

export type Part =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted?: boolean }
  | ToolCallPart;

/** A tool call made by the model. `args` is the parsed JSON object of its arguments. */
export interface ToolCallPart {
  type: "toolCall";
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** Set when the model's arguments were not a valid JSON object; `args` is then empty. */
  argsError?: string;
}

/**
 * A provider-native copy of a message. Kept so a later request to the same backend can
 * send back exactly what it received (thinking signatures, response ids), which keeps the
 * prompt-cache prefix byte-identical. Other backends fall back to the neutral parts.
 */
export interface NativeMessage {
  adapter: string;
  data: unknown;
}

export type ConversationMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; parts: Part[]; native?: NativeMessage }
  | { role: "tool"; callId: string; name: string; content: string; isError: boolean };

/** What the model is told about a tool: its name, what it does, and a JSON Schema of its arguments. */
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Usage {
  /** Uncached input tokens. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** USD. */
  cost: number;
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    cost: a.cost + b.cost,
  };
}

/** Total prompt size of a request: everything the model read, cached or not. */
export function promptTokens(u: Usage): number {
  return u.input + u.cacheRead + u.cacheWrite;
}

export type StopReason = "stop" | "toolUse" | "length" | "aborted" | "error";

export interface StreamRequest {
  model: ModelInfo;
  system: string;
  messages: ConversationMessage[];
  /** Tools the model may call, in a fixed order. */
  tools?: ToolSchema[];
  /** Stable per session; providers use it for prompt caching and request affinity. */
  sessionId: string;
  effort?: Effort;
  cacheRetention?: "short" | "long" | "none";
  signal?: AbortSignal;
}

export interface StreamResult {
  parts: Part[];
  native?: NativeMessage;
  usage: Usage;
  stopReason: StopReason;
  error?: string;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /** The model started writing a tool call; arguments are not complete yet. */
  | { type: "toolcall.start"; id: string; name: string }
  /** A tool call whose arguments are complete. Emitted before the reply ends, so the tool can start early. */
  | { type: "toolcall"; call: ToolCallPart }
  | { type: "done"; result: StreamResult };

export interface ModelProvider {
  /** Every model this provider can serve. */
  listModels(): ModelInfo[];
  /** Resolve "provider/model" or a bare model id. */
  resolveModel(ref: string): ModelInfo | undefined;
  /** Whether credentials for this model's provider are available. */
  isConfigured(model: ModelInfo): Promise<boolean>;
  /** Stream one model response. Never throws after returning: failures end in a `done` event. */
  stream(request: StreamRequest): AsyncIterable<StreamEvent>;
  /** Release per-session resources such as pooled connections. */
  closeSession?(sessionId: string): void;
}
