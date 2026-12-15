import type { AgentSpec } from "../agents/types.js";
import { agentModel, agentParts, isAgentModel } from "./resolve.js";
import {
  type FailureKind,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  type ProviderSwitch,
  type StreamEvent,
  type StreamRequest,
  type StreamResult,
  ZERO_USAGE,
} from "../provider.js";

/** Model ref (or alias, or `role:`) → the models to try, in order, when it fails. `"*"` applies to any model without its own chain. */
export type FallbackChains = Record<string, string[]>;

export interface FallbackProviderOptions {
  chains: FallbackChains;
  /** Resolves chain entries and the chains' keys; defaults to the inner provider's resolveModel. */
  resolve?: (ref: string) => ModelInfo | undefined;
  /** Agent backends: listed after the catalog's models, and configured when their command is on PATH. */
  agents?: () => AgentSpec[];
  /** How long a failed primary is skipped; default 5 minutes. */
  cooldownMs?: number;
  now?: () => number;
}

/** Failures another provider could fix (Phase 4 §3.1). Context errors and refusals are not among them. */
const RETRYABLE: ReadonlySet<FailureKind> = new Set(["network", "timeout", "server", "overloaded", "rate_limit", "quota", "auth", "no_credentials"]);

export function isRetryableFailure(kind: FailureKind): boolean {
  return RETRYABLE.has(kind);
}

const CONTEXT = /prompt is too long|request_too_large|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|context_length_exceeded|exceeds? the (model'?s? )?(context|token)|reduce the length/i;
const REFUSAL = /refus(al|ed)|content.?(policy|filter)|safety|blocked by|violat/i;
const NO_CREDENTIALS = /no api key|not configured|missing (api )?key|api key (is )?(missing|not set|required)|no credentials/i;
const QUOTA = /insufficient_quota|quota exceeded|out of budget|billing|usage limit/i;
const RATE = /rate.?limit|too many requests|throttl|(?<![a-z0-9])429(?![a-z0-9])/i;
const OVERLOADED = /overloaded|server_busy|servers are currently busy|high demand|at capacity|(?<![a-z0-9])529(?![a-z0-9])/i;
const AUTH = /unauthori[sz]ed|invalid.{0,12}(api.?key|x-api-key|token|credentials)|authentication|permission denied|forbidden|(?<![a-z0-9])(401|403)(?![a-z0-9])/i;
const TIMEOUT = /timed? ?out|timeout|deadline exceeded|ETIMEDOUT/i;
const SERVER = /(?<![a-z0-9])5\d\d(?![a-z0-9])|server.?error|internal.?error|service.?(is.?)?(temporarily.?)?unavailable|bad gateway|upstream|api_error/i;
const NETWORK = /fetch failed|network|socket|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|connection (error|refused|reset|closed)|other side closed|stream ended without/i;

/** Why a request failed: the provider's own classification when given, otherwise read from the error text. */
export function classifyFailure(result: Pick<StreamResult, "error" | "failure">): FailureKind {
  if (result.failure) return result.failure;
  const text = result.error ?? "";
  if (CONTEXT.test(text)) return "context";
  if (NO_CREDENTIALS.test(text)) return "no_credentials";
  if (QUOTA.test(text)) return "quota";
  if (RATE.test(text)) return "rate_limit";
  if (OVERLOADED.test(text)) return "overloaded";
  if (AUTH.test(text)) return "auth";
  if (TIMEOUT.test(text)) return "timeout";
  if (SERVER.test(text)) return "server";
  if (NETWORK.test(text)) return "network";
  if (REFUSAL.test(text)) return "refusal";
  return "other";
}

/** A few words for a notice: "overloaded", "rate-limited", … */
export function failureLabel(kind: FailureKind): string {
  switch (kind) {
    case "network":
      return "network error";
    case "timeout":
      return "timed out";
    case "server":
      return "server error";
    case "overloaded":
      return "overloaded";
    case "rate_limit":
      return "rate-limited";
    case "quota":
      return "out of quota";
    case "auth":
      return "key rejected";
    case "no_credentials":
      return "no API key";
    case "context":
      return "prompt too long";
    case "refusal":
      return "refused";
    default:
      return "error";
  }
}

/**
 * The notice for a switch, e.g. "Claude Sonnet 5.5 failed (overloaded); using Gemini 3.8
 * Flash for this turn" or "Rate-limited on key `work`; switched to key `personal`".
 * `name` turns a model ref into a display name.
 */
export function switchNotice(event: ProviderSwitch, name: (ref: string) => string = (ref) => ref): string {
  if (event.type === "model.fallback") return `${name(event.from)} failed (${event.reason}); using ${name(event.to)} for this turn.`;
  const what =
    event.reason === "rate-limited"
      ? `Rate-limited on key \`${event.from}\``
      : `Key \`${event.from}\` was ${event.reason === "forbidden" ? "refused" : "rejected"} by ${event.provider}`;
  return `${what}; switched to key \`${event.to}\`.`;
}

interface Failure {
  at: number;
  reason: string;
  /** The skip on a later turn has been announced. */
  announced: boolean;
}

/**
 * Retries a request on the next model in a fallback chain when it fails before any text,
 * thinking or tool call has streamed, for a reason another provider could fix. Every switch
 * is sent as a `switch` event, and the final result names the model that produced it. A
 * primary that failed is skipped for `cooldownMs`; the first turn that skips it says so once.
 * A failure after output started is passed through as is: a second model cannot finish the
 * first one's half-written reply.
 */
export class FallbackProvider implements ModelProvider {
  private readonly failures = new Map<string, Failure>();
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(
    readonly inner: ModelProvider,
    private readonly opts: FallbackProviderOptions,
  ) {
    this.cooldownMs = opts.cooldownMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  listModels(): ModelInfo[] {
    const agents = this.opts.agents?.().filter((a) => a.status === "ready").map((a) => agentModel(a)) ?? [];
    return agents.length > 0 ? [...this.inner.listModels(), ...agents] : this.inner.listModels();
  }

  resolveModel(ref: string): ModelInfo | undefined {
    return this.opts.resolve ? this.opts.resolve(ref) : this.inner.resolveModel(ref);
  }

  isConfigured(model: ModelInfo): Promise<boolean> {
    if (isAgentModel(model)) return Promise.resolve(this.opts.agents?.().find((a) => a.id === agentParts(model).agentId)?.status === "ready");
    return this.inner.isConfigured(model);
  }

  closeSession(sessionId: string): void {
    this.inner.closeSession?.(sessionId);
  }

  /** The models tried after `model`, in order: its own chain, or the `"*"` chain. */
  chainFor(model: ModelInfo): ModelInfo[] {
    const ref = modelRef(model);
    let entries: string[] | undefined;
    for (const [key, chain] of Object.entries(this.opts.chains)) {
      if (key === "*") continue;
      const target = key === ref ? model : this.resolveModel(key);
      if (target && modelRef(target) === ref) {
        entries = chain;
        break;
      }
    }
    entries ??= this.opts.chains["*"] ?? [];
    const seen = new Set([ref]);
    const out: ModelInfo[] = [];
    for (const entry of entries) {
      const found = this.resolveModel(entry);
      if (!found || seen.has(modelRef(found))) continue;
      seen.add(modelRef(found));
      out.push(found);
    }
    return out;
  }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    const primary = request.model;
    const chain = primary.provider === "agent" ? [] : this.chainFor(primary);
    if (chain.length === 0) {
      yield* this.inner.stream(request);
      return;
    }
    const candidates = [primary, ...chain];
    const now = this.now();
    const recent = (m: ModelInfo) => {
      const f = this.failures.get(modelRef(m));
      return f !== undefined && now - f.at < this.cooldownMs ? f : undefined;
    };

    let index = 0;
    const primaryFailure = recent(primary);
    if (primaryFailure) {
      const next = await this.nextUsable(candidates, 0, (m) => recent(m) === undefined);
      if (next !== undefined) {
        index = next;
        // A new turn starts with a user message: say once that the chain starts further down.
        if (!primaryFailure.announced && request.messages.at(-1)?.role === "user") {
          primaryFailure.announced = true;
          const minutes = Math.max(1, Math.round((now - primaryFailure.at) / 60_000));
          yield switchEvent(primary, candidates[index]!, `${primaryFailure.reason} ${minutes} min ago`);
        }
      }
    }

    for (;;) {
      const model = candidates[index]!;
      let output = false;
      let result: StreamResult | undefined;
      try {
        for await (const event of this.inner.stream({ ...request, model })) {
          if (event.type === "done") {
            result = event.result;
            break;
          }
          if (event.type !== "switch") output = true;
          yield event;
        }
      } catch (error) {
        result = { parts: [], usage: ZERO_USAGE, stopReason: "error", error: error instanceof Error ? error.message : String(error) };
      }
      result ??= { parts: [], usage: ZERO_USAGE, stopReason: request.signal?.aborted ? "aborted" : "error", error: "The model stream ended without a result." };

      const failed = result.stopReason === "error" && !output && !request.signal?.aborted;
      const kind = failed ? classifyFailure(result) : undefined;
      if (kind !== undefined && isRetryableFailure(kind)) {
        const reason = failureLabel(kind);
        this.failures.set(modelRef(model), { at: this.now(), reason, announced: false });
        const next = await this.nextUsable(candidates, index, () => true);
        if (next !== undefined) {
          yield switchEvent(model, candidates[next]!, reason);
          index = next;
          continue;
        }
      } else if (result.stopReason !== "error" && model === primary) {
        this.failures.delete(modelRef(primary));
      }
      yield { type: "done", result: model === primary ? result : { ...result, model } };
      return;
    }
  }

  /** The index of the next candidate after `from` that has credentials and passes `ok`. */
  private async nextUsable(candidates: ModelInfo[], from: number, ok: (m: ModelInfo) => boolean): Promise<number | undefined> {
    for (let i = from + 1; i < candidates.length; i++) {
      const m = candidates[i]!;
      if (!ok(m)) continue;
      try {
        if (await this.inner.isConfigured(m)) return i;
      } catch {
        // Not usable.
      }
    }
    return undefined;
  }
}

function switchEvent(from: ModelInfo, to: ModelInfo, reason: string): StreamEvent {
  return { type: "switch", event: { type: "model.fallback", from: modelRef(from), to: modelRef(to), reason } };
}
