import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiKeyAuth, type Api, createProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { builtinProviderIds } from "./builtins.js";

/** The wire APIs a custom endpoint may speak. */
export type CustomApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface CustomModelConfig {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  /** USD per million tokens. Without it the model has no known price. */
  cost?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** A custom endpoint from config `providers` (Phase 4 §2.2), Ollama, or the models.dev catalog. */
export interface CustomProviderConfig {
  api: CustomApi;
  baseUrl: string;
  name?: string;
  /** Environment variable holding the key. A key saved with `fry auth add <id>` works too. */
  apiKeyEnv?: string;
  /** No key needed (local servers such as Ollama). */
  keyless?: boolean;
  headers?: Record<string, string>;
  models: CustomModelConfig[];
}

const API_IDS: readonly CustomApi[] = ["openai-completions", "openai-responses", "anthropic-messages"];
const DEFAULT_CONTEXT = 128_000;
const DEFAULT_OUTPUT = 16_384;

/** Problems with a custom provider entry, for a notice; empty when it is usable. */
export function checkCustomProvider(id: string, config: unknown): string[] {
  const problems: string[] = [];
  const c = config as Partial<CustomProviderConfig> | undefined;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) problems.push(`provider id "${id}" may use only letters, digits, ".", "_" and "-"`);
  if (!c || typeof c !== "object") return [...problems, `providers.${id} is not an object`];
  if (!c.api || !API_IDS.includes(c.api)) problems.push(`providers.${id}.api must be one of ${API_IDS.join(", ")}`);
  if (typeof c.baseUrl !== "string" || !/^https?:\/\//.test(c.baseUrl)) problems.push(`providers.${id}.baseUrl must be an http(s) URL`);
  if (!Array.isArray(c.models) || c.models.length === 0) problems.push(`providers.${id}.models must list at least one model`);
  else if (c.models.some((m) => !m || typeof m.id !== "string" || !m.id)) problems.push(`providers.${id}.models entries need an "id"`);
  return problems;
}

/** A pi-ai provider for a custom endpoint. */
export function customProvider(id: string, config: CustomProviderConfig): Provider {
  const models: Model<Api>[] = config.models.map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    api: config.api,
    provider: id,
    baseUrl: config.baseUrl,
    input: ["text"],
    cost: { input: m.cost?.input ?? 0, output: m.cost?.output ?? 0, cacheRead: m.cost?.cacheRead ?? 0, cacheWrite: m.cost?.cacheWrite ?? 0 },
    reasoning: m.reasoning ?? false,
    contextWindow: m.contextWindow ?? DEFAULT_CONTEXT,
    maxTokens: m.maxOutput ?? DEFAULT_OUTPUT,
    ...(config.headers ? { headers: config.headers } : {}),
  }));
  const api = config.api === "anthropic-messages" ? anthropicMessagesApi() : config.api === "openai-responses" ? openAIResponsesApi() : openAICompletionsApi();
  return createProvider({ id, name: config.name ?? id, baseUrl: config.baseUrl, auth: { apiKey: customAuth(id, config) }, models, api });
}

function customAuth(id: string, config: CustomProviderConfig): ApiKeyAuth {
  return {
    name: `${config.name ?? id} API key`,
    resolve: async ({ ctx, credential, signal }) => {
      signal.throwIfAborted();
      if (credential?.key) return { auth: { apiKey: credential.key }, source: "stored credential" };
      const fromEnv = config.apiKeyEnv ? await ctx.env(config.apiKeyEnv) : undefined;
      if (fromEnv) return { auth: { apiKey: fromEnv }, source: config.apiKeyEnv };
      // OpenAI-style clients insist on some key; local servers ignore it.
      if (config.keyless) return { auth: { apiKey: "none" }, source: "no key needed" };
      return undefined;
    },
  };
}

// ── Ollama ─────────────────────────────────────────────────────

export interface OllamaOptions {
  /** Defaults to OLLAMA_HOST, then http://127.0.0.1:11434. */
  host?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** Ollama's address from OLLAMA_HOST ("host", "host:port" or a URL), as a base URL without a trailing slash. */
export function ollamaBaseUrl(host: string | undefined): string {
  const value = (host ?? "").trim() || "127.0.0.1";
  // As Ollama reads it: a bare host gets port 11434; a URL keeps its scheme's default port.
  const bare = !/^https?:\/\//.test(value);
  const url = new URL(bare ? `http://${value}` : value);
  // Listening on every interface is reached through loopback.
  if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "127.0.0.1";
  if (bare && !url.port) url.port = "11434";
  return url.toString().replace(/\/+$/, "");
}

/**
 * Ask a local Ollama for its models (`/api/tags`, within `timeoutMs`, 300 ms by default) and
 * describe them as the `ollama` custom provider, served through Ollama's OpenAI-compatible
 * endpoint at `/v1`. Resolves undefined, silently, when Ollama is not running or has no models.
 */
export async function detectOllama(opts: OllamaOptions = {}): Promise<CustomProviderConfig | undefined> {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetch ?? globalThis.fetch;
  let base: string;
  try {
    base = ollamaBaseUrl(opts.host ?? env.OLLAMA_HOST);
  } catch {
    return undefined;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 300);
  try {
    const response = await doFetch(`${base}/api/tags`, { signal: controller.signal });
    if (!response.ok) return undefined;
    const data = (await response.json()) as { models?: { name?: string; model?: string; details?: { parameter_size?: string } }[] };
    const models: CustomModelConfig[] = [];
    for (const m of data.models ?? []) {
      const id = m.name ?? m.model;
      if (typeof id !== "string" || !id) continue;
      // /api/tags does not report the context length; Ollama serves at most what its num_ctx allows.
      models.push({ id, name: `${id} (Ollama)`, contextWindow: 32_768, maxOutput: 8_192 });
    }
    if (models.length === 0) return undefined;
    return { api: "openai-completions", baseUrl: `${base}/v1`, name: "Ollama", keyless: true, models };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// ── models.dev catalog ─────────────────────────────────────────

export const MODELS_DEV_URL = "https://models.dev/api.json";
const CATALOG_FILE = "catalog.json";

interface ModelsDevModel {
  id?: string;
  name?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  limit?: { context?: number; output?: number };
  modalities?: { output?: string[] };
}

interface ModelsDevProvider {
  id?: string;
  name?: string;
  env?: string[];
  npm?: string;
  api?: string;
  models?: Record<string, ModelsDevModel>;
}

export interface CatalogFile {
  source: string;
  fetchedAt: string;
  providers: Record<string, CustomProviderConfig>;
}

/**
 * Keep the models.dev providers that speak the OpenAI-compatible API, have a base URL and
 * are not already among `known` (pi-ai's own). Only models that can call tools are kept.
 */
export function catalogFromModelsDev(data: unknown, known: ReadonlySet<string>): Record<string, CustomProviderConfig> {
  const out: Record<string, CustomProviderConfig> = {};
  if (!data || typeof data !== "object") return out;
  for (const [key, raw] of Object.entries(data as Record<string, ModelsDevProvider>)) {
    const id = raw?.id ?? key;
    if (!raw || known.has(id) || raw.npm !== "@ai-sdk/openai-compatible") continue;
    if (typeof raw.api !== "string" || !/^https?:\/\//.test(raw.api)) continue;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id)) continue;
    const models: CustomModelConfig[] = [];
    for (const [modelKey, m] of Object.entries(raw.models ?? {})) {
      if (!m || m.tool_call === false) continue;
      if (m.modalities?.output && !m.modalities.output.includes("text")) continue;
      const cost = m.cost && typeof m.cost.input === "number" && typeof m.cost.output === "number"
        ? { input: m.cost.input, output: m.cost.output, cacheRead: m.cost.cache_read ?? 0, cacheWrite: m.cost.cache_write ?? 0 }
        : undefined;
      models.push({
        id: m.id ?? modelKey,
        name: m.name ?? m.id ?? modelKey,
        reasoning: m.reasoning === true,
        ...(m.limit?.context ? { contextWindow: m.limit.context } : {}),
        ...(m.limit?.output ? { maxOutput: m.limit.output } : {}),
        ...(cost ? { cost } : {}),
      });
    }
    if (models.length === 0) continue;
    out[id] = {
      api: "openai-completions",
      baseUrl: raw.api.replace(/\/+$/, ""),
      name: raw.name ?? id,
      ...(raw.env?.[0] ? { apiKeyEnv: raw.env[0] } : {}),
      models,
    };
  }
  return out;
}

/**
 * `fry models --refresh`: download models.dev, keep what pi-ai lacks, and write
 * `<dataDir>/catalog.json`. Only ever run because the user asked. Throws on a network or
 * format error, leaving any earlier catalog in place.
 */
export async function refreshCatalog(
  dataDir: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  known: ReadonlySet<string> = builtinProviderIds(),
): Promise<{ path: string; providers: number; models: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let data: unknown;
  try {
    const response = await fetchImpl(MODELS_DEV_URL, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`models.dev answered HTTP ${response.status}`);
    data = await response.json();
  } finally {
    clearTimeout(timer);
  }
  const providers = catalogFromModelsDev(data, known);
  const file: CatalogFile = { source: MODELS_DEV_URL, fetchedAt: new Date().toISOString(), providers };
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, CATALOG_FILE);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(tmp, path);
  return { path, providers: Object.keys(providers).length, models: Object.values(providers).reduce((n, p) => n + p.models.length, 0) };
}

/** The providers saved by the last refresh; empty when there is none or the file is broken. */
export function loadCatalog(dataDir: string): Record<string, CustomProviderConfig> {
  const path = join(dataDir, CATALOG_FILE);
  if (!existsSync(path)) return {};
  try {
    const file = JSON.parse(readFileSync(path, "utf8")) as Partial<CatalogFile>;
    const out: Record<string, CustomProviderConfig> = {};
    for (const [id, p] of Object.entries(file.providers ?? {})) if (checkCustomProvider(id, p).length === 0) out[id] = p;
    return out;
  } catch {
    return {};
  }
}

/** When the catalog was last refreshed, if ever. */
export function catalogDate(dataDir: string): string | undefined {
  try {
    return (JSON.parse(readFileSync(join(dataDir, CATALOG_FILE), "utf8")) as Partial<CatalogFile>).fetchedAt;
  } catch {
    return undefined;
  }
}
