import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StreamEvent, StreamRequest } from "@fry/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CustomProviderConfig,
  catalogFromModelsDev,
  checkCustomProvider,
  detectOllama,
  loadCatalog,
  ollamaBaseUrl,
  PiProvider,
  type PiProviderOptions,
  refreshCatalog,
} from "../src/index.js";

const PROXY: CustomProviderConfig = {
  api: "openai-completions",
  baseUrl: "http://proxy.test/v1",
  apiKeyEnv: "FRY_TEST_PROXY_KEY",
  models: [{ id: "qwen3-coder", contextWindow: 128_000, maxOutput: 16_000 }],
};

const make = (opts: Partial<PiProviderOptions> = {}) => new PiProvider({ version: "test", maxRetries: 0, ...opts });

/** An OpenAI chat-completions stream that says `text`. */
function sse(text: string): Response {
  const chunk = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
  const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "qwen3-coder" };
  const body =
    chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) +
    chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) +
    "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message, type: "error", code: String(status) } }), { status, headers: { "content-type": "application/json" } });
}

/** A fake endpoint: answers per bearer key, and records which keys were used. */
function endpoint(byKey: Record<string, () => Response>) {
  const used: string[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const key = (headers.get("authorization") ?? "").replace(/^Bearer /, "");
    used.push(key);
    return (byKey[key] ?? (() => errorResponse(401, "unknown key")))();
  }) as typeof globalThis.fetch;
  return { fetch, used };
}

async function run(p: PiProvider, ref = "work-proxy/qwen3-coder"): Promise<StreamEvent[]> {
  const model = p.resolveModel(ref)!;
  const request: StreamRequest = { model, system: "s", messages: [{ role: "user", text: "hi" }], sessionId: "t" };
  const out: StreamEvent[] = [];
  for await (const e of p.stream(request)) out.push(e);
  return out;
}

const text = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
const switches = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "switch" ? [e.event] : []));
const result = (events: StreamEvent[]) => {
  const last = events.at(-1);
  if (last?.type !== "done") throw new Error("no done event");
  return last.result;
};

afterEach(() => {
  delete process.env.FRY_TEST_PROXY_KEY;
});

describe("full catalog", () => {
  it("lists every chat provider pi-ai ships, loading the long tail only when needed", () => {
    const p = make();
    expect(p.resolveModel("sonnet")?.provider).toBe("anthropic");
    expect((p as unknown as { allLoaded: boolean }).allLoaded).toBe(false);
    const providers = new Set(p.listModels().map((m) => m.provider));
    for (const id of ["anthropic", "google", "openai", "openrouter", "groq", "mistral", "xai", "deepseek", "cerebras", "fireworks", "together", "huggingface", "vercel-ai-gateway", "amazon-bedrock", "google-vertex", "azure", "moonshotai", "zai", "minimax", "demo"]) {
      expect(providers.has(id), id).toBe(true);
    }
    expect(providers.has("openai-codex")).toBe(false);
    expect(providers.size).toBeGreaterThanOrEqual(40);
  });

  it("resolves a model of a lazily loaded provider by its full ref", () => {
    const p = make();
    const groq = p.listModels().find((m) => m.provider === "groq")!;
    const fresh = make();
    expect(fresh.resolveModel(`groq/${groq.id}`)?.provider).toBe("groq");
    expect(make().resolveModel("claude-haiku-5-5")?.provider).toBe("anthropic");
  });
});

describe("custom providers", () => {
  it("adds config endpoints as provider/model, with no price and no key until one is set", async () => {
    const p = make({ customProviders: { "work-proxy": PROXY } });
    const model = p.resolveModel("work-proxy/qwen3-coder")!;
    expect(model).toMatchObject({ provider: "work-proxy", id: "qwen3-coder", contextWindow: 128_000, maxOutput: 16_000 });
    expect(model.cost).toBeUndefined();
    expect(await p.isConfigured(model)).toBe(false);
    const events = await run(p);
    expect(result(events)).toMatchObject({ stopReason: "error", failure: "no_credentials" });

    process.env.FRY_TEST_PROXY_KEY = "env-key-1234";
    expect(await p.credentials("work-proxy")).toEqual({ configured: true, env: "FRY_TEST_PROXY_KEY", stored: [] });
  });

  it("streams through the endpoint with a stored key", async () => {
    const { fetch, used } = endpoint({ "stored-key-1": () => sse("Hello from the proxy") });
    const p = make({ customProviders: { "work-proxy": PROXY }, keys: () => [{ label: "default", key: "stored-key-1" }], fetch });
    const events = await run(p);
    expect(text(events)).toBe("Hello from the proxy");
    expect(result(events).stopReason).toBe("stop");
    expect(used).toEqual(["stored-key-1"]);
  });

  it("checks entries before use", () => {
    expect(checkCustomProvider("work-proxy", PROXY)).toEqual([]);
    expect(checkCustomProvider("bad id", { api: "grpc", baseUrl: "ftp://x", models: [] })).toHaveLength(4);
  });
});

describe("key pools", () => {
  const pool = [
    { label: "work", key: "key-work-0001" },
    { label: "personal", key: "key-personal-0002" },
  ];

  it("rotates to the next key on 429, rests the limited key for 60 s, then uses it again", async () => {
    let now = 1_000_000;
    let limited = true;
    const { fetch, used } = endpoint({
      "key-work-0001": () => (limited ? errorResponse(429, "Rate limit reached") : sse("work again")),
      "key-personal-0002": () => sse("from personal"),
    });
    const p = make({ customProviders: { "work-proxy": PROXY }, keys: () => pool, fetch, now: () => now, maxRetries: 3 });

    const first = await run(p);
    expect(switches(first)).toEqual([{ type: "auth.rotated", provider: "work-proxy", from: "work", to: "personal", reason: "rate-limited" }]);
    expect(text(first)).toBe("from personal");
    // Rotation does not wait out pi's own retries.
    expect(used).toEqual(["key-work-0001", "key-personal-0002"]);

    const second = await run(p);
    expect(switches(second)).toEqual([]);
    expect(used.at(-1)).toBe("key-personal-0002");

    now += 61_000;
    limited = false;
    const third = await run(p);
    expect(text(third)).toBe("work again");
  });

  it("rests a refused key until restart, and reports when every key is refused", async () => {
    const { fetch } = endpoint({ "key-work-0001": () => errorResponse(401, "invalid api key"), "key-personal-0002": () => errorResponse(403, "forbidden") });
    let now = 0;
    const p = make({ customProviders: { "work-proxy": PROXY }, keys: () => pool, fetch, now: () => now });
    const first = await run(p);
    expect(switches(first)).toEqual([{ type: "auth.rotated", provider: "work-proxy", from: "work", to: "personal", reason: "unauthorized" }]);
    expect(result(first)).toMatchObject({ stopReason: "error", failure: "auth" });
    now += 3_600_000;
    const second = await run(p);
    expect(switches(second)).toEqual([]);
    expect(result(second)).toMatchObject({ stopReason: "error", failure: "auth" });
    expect(result(second).error).toContain("Every key for work-proxy was refused");
  });

  it("puts the environment's key first", async () => {
    process.env.FRY_TEST_PROXY_KEY = "env-key-0000";
    const { fetch, used } = endpoint({ "env-key-0000": () => errorResponse(429, "slow down"), "key-work-0001": () => sse("ok") });
    const p = make({ customProviders: { "work-proxy": PROXY }, keys: () => pool, fetch });
    const events = await run(p);
    expect(used).toEqual(["env-key-0000", "key-work-0001"]);
    expect(switches(events)).toEqual([{ type: "auth.rotated", provider: "work-proxy", from: "FRY_TEST_PROXY_KEY", to: "work", reason: "rate-limited" }]);
  });

  it("keeps reading the one-key apiKey option", async () => {
    const { fetch, used } = endpoint({ "legacy-key-9": () => sse("legacy") });
    const p = make({ customProviders: { "work-proxy": PROXY }, apiKey: (id) => (id === "work-proxy" ? "legacy-key-9" : undefined), fetch });
    expect(text(await run(p))).toBe("legacy");
    expect(used).toEqual(["legacy-key-9"]);
  });
});

describe("Ollama", () => {
  const tags = { models: [{ name: "qwen3-coder:30b" }, { name: "llama4:latest" }] };

  it("turns /api/tags into a keyless OpenAI-compatible provider", async () => {
    let asked = "";
    const fetch = (async (url: unknown) => {
      asked = String(url);
      return Response.json(tags);
    }) as typeof globalThis.fetch;
    const found = await detectOllama({ fetch, env: {} });
    expect(asked).toBe("http://127.0.0.1:11434/api/tags");
    expect(found).toMatchObject({ api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", keyless: true });
    expect(found?.models.map((m) => m.id)).toEqual(["qwen3-coder:30b", "llama4:latest"]);

    const p = make({ customProviders: { ollama: found! } });
    const model = p.resolveModel("ollama/qwen3-coder:30b")!;
    expect(await p.isConfigured(model)).toBe(true);
    expect(model.cost).toBeUndefined();
  });

  it("follows OLLAMA_HOST and is silent when Ollama is absent or slow", async () => {
    expect(ollamaBaseUrl("0.0.0.0")).toBe("http://127.0.0.1:11434");
    expect(ollamaBaseUrl("gpu-box:9000")).toBe("http://gpu-box:9000");
    expect(ollamaBaseUrl("https://ollama.example.com")).toBe("https://ollama.example.com");
    const refused = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    expect(await detectOllama({ fetch: refused, env: { OLLAMA_HOST: "gpu-box:9000" } })).toBeUndefined();
    const slow = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof globalThis.fetch;
    const started = Date.now();
    expect(await detectOllama({ fetch: slow, env: {}, timeoutMs: 50 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await detectOllama({ fetch: (async () => Response.json({ models: [] })) as typeof globalThis.fetch, env: {} })).toBeUndefined();
  });
});

describe("models.dev refresh", () => {
  const api = {
    groq: { id: "groq", npm: "@ai-sdk/openai-compatible", api: "https://api.groq.com/openai/v1", env: ["GROQ_API_KEY"], models: { m: { id: "m", tool_call: true } } },
    "acme-ai": {
      id: "acme-ai",
      name: "Acme AI",
      npm: "@ai-sdk/openai-compatible",
      api: "https://api.acme.test/v1/",
      env: ["ACME_API_KEY"],
      models: {
        "acme-coder": { id: "acme-coder", name: "Acme Coder", tool_call: true, reasoning: true, cost: { input: 1, output: 2, cache_read: 0.1 }, limit: { context: 64_000, output: 8_000 } },
        "acme-chat": { id: "acme-chat", tool_call: false },
        "acme-image": { id: "acme-image", tool_call: true, modalities: { output: ["image"] } },
      },
    },
    "native-sdk": { id: "native-sdk", npm: "@ai-sdk/anthropic", api: "https://x.test", models: { a: { id: "a" } } },
    "no-url": { id: "no-url", npm: "@ai-sdk/openai-compatible", models: { a: { id: "a" } } },
  };

  it("keeps OpenAI-compatible providers pi-ai lacks, with tool-calling text models only", () => {
    const out = catalogFromModelsDev(api, new Set(["groq"]));
    expect(Object.keys(out)).toEqual(["acme-ai"]);
    expect(out["acme-ai"]).toEqual({
      api: "openai-completions",
      baseUrl: "https://api.acme.test/v1",
      name: "Acme AI",
      apiKeyEnv: "ACME_API_KEY",
      models: [{ id: "acme-coder", name: "Acme Coder", reasoning: true, contextWindow: 64_000, maxOutput: 8_000, cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 } }],
    });
  });

  it("downloads with the given fetch, writes catalog.json, and the catalog loads as providers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-catalog-"));
    let asked = "";
    const fetch = (async (url: unknown) => {
      asked = String(url);
      return Response.json(api);
    }) as typeof globalThis.fetch;
    const res = await refreshCatalog(dir, fetch);
    expect(asked).toBe("https://models.dev/api.json");
    expect(res).toEqual({ path: join(dir, "catalog.json"), providers: 1, models: 1 });
    expect(JSON.parse(readFileSync(res.path, "utf8")).providers["acme-ai"].models).toHaveLength(1);

    const catalog = loadCatalog(dir);
    const p = make({ customProviders: catalog });
    const model = p.resolveModel("acme-ai/acme-coder")!;
    expect(model.cost).toEqual({ input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 });
    expect(await p.isConfigured(model)).toBe(false);
  });

  it("leaves the old catalog alone when the download fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-catalog-"));
    const fail = (async () => new Response("nope", { status: 503 })) as typeof globalThis.fetch;
    await expect(refreshCatalog(dir, fail)).rejects.toThrow("HTTP 503");
    expect(existsSync(join(dir, "catalog.json"))).toBe(false);
    expect(loadCatalog(dir)).toEqual({});
  });
});
