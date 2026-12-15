import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agentModel,
  classifyFailure,
  createModelResolver,
  EventLog,
  FallbackProvider,
  type LoggedEvent,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  Redactor,
  Session,
  type SessionOptions,
  type StreamEvent,
  type StreamRequest,
  type StreamResult,
  switchNotice,
} from "../src/index.js";

const model = (provider: string, id: string, name = id): ModelInfo => ({ provider, id, name, contextWindow: 200_000, maxOutput: 8_000, reasoning: false });
const SONNET = model("anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5");
const GEMINI = model("google", "gemini-3.8-flash", "Gemini 3.8 Flash");
const GPT = model("openai", "gpt-5.5", "GPT-5.5");
const HAIKU = model("anthropic", "claude-haiku-5-5", "Claude Haiku 5.5");
const MODELS = [SONNET, GEMINI, GPT, HAIKU];

type Behaviour = { text?: string; error?: string; failure?: StreamResult["failure"]; errorAfterText?: string; rotate?: boolean };

/** Answers per model ref; each request takes the next behaviour queued for its model, or a plain reply. */
class MultiProvider implements ModelProvider {
  readonly requests: { model: string; summary: boolean; last: string }[] = [];
  private queues = new Map<string, Behaviour[]>();
  unconfigured = new Set<string>();

  queue(ref: string, ...b: Behaviour[]): this {
    this.queues.set(ref, [...(this.queues.get(ref) ?? []), ...b]);
    return this;
  }
  listModels(): ModelInfo[] {
    return MODELS;
  }
  resolveModel(ref: string): ModelInfo | undefined {
    const aliases: Record<string, string> = { sonnet: "anthropic/claude-sonnet-5-5", gemini: "google/gemini-3.8-flash", haiku: "anthropic/claude-haiku-5-5" };
    const wanted = aliases[ref] ?? ref;
    return MODELS.find((m) => modelRef(m) === wanted);
  }
  async isConfigured(m: ModelInfo): Promise<boolean> {
    return !this.unconfigured.has(modelRef(m));
  }
  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    const ref = modelRef(request.model);
    const last = request.messages.at(-1);
    const lastText = last?.role === "user" ? last.text : "";
    const summary = lastText.includes("<context-management>");
    this.requests.push({ model: ref, summary, last: lastText });
    // Prompt size as a real provider would report it; the session measures context from it.
    const usage = { input: Math.ceil((JSON.stringify(request.messages).length + request.system.length) / 4), output: 10, cacheRead: 0, cacheWrite: 0, cost: 0 };
    if (summary) {
      const text = "Summary of the conversation so far: the user asked for several things and they were done. ".repeat(3);
      yield { type: "text", delta: text };
      yield { type: "done", result: { parts: [{ type: "text", text }], usage, stopReason: "stop" } };
      return;
    }
    const b = this.queues.get(ref)?.shift() ?? { text: `reply from ${ref}` };
    if (b.rotate) yield { type: "switch", event: { type: "auth.rotated", provider: request.model.provider, from: "work", to: "personal", reason: "rate-limited" } };
    if (b.errorAfterText) {
      yield { type: "text", delta: b.errorAfterText };
      yield { type: "done", result: { parts: [{ type: "text", text: b.errorAfterText }], usage, stopReason: "error", error: "connection reset" } };
      return;
    }
    if (b.error !== undefined) {
      yield { type: "done", result: { parts: [], usage, stopReason: "error", error: b.error, ...(b.failure ? { failure: b.failure } : {}) } };
      return;
    }
    const text = b.text ?? "ok";
    yield { type: "text", delta: text };
    yield { type: "done", result: { parts: [{ type: "text", text }], usage, stopReason: "stop" } };
  }
}

function setup(provider: ModelProvider, over: Partial<SessionOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "fry-models-"));
  const log = new EventLog(":memory:");
  const session = Session.create({
    log,
    provider,
    model: SONNET,
    cwd,
    version: "test",
    snapshot: () => ({ cwd, date: "2026-12-15" }),
    instructions: false,
    spillRoot: join(cwd, ".spill"),
    redactor: new Redactor({}),
    jobPollMs: 0,
    tools: [],
    ...over,
  });
  return { session, log };
}

const ofType = <T extends LoggedEvent["type"]>(events: LoggedEvent[], type: T) => events.filter((e) => e.type === type) as Extract<LoggedEvent, { type: T }>[];

async function collect(p: ModelProvider, request: Partial<StreamRequest> = {}): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of p.stream({ model: SONNET, system: "s", messages: [{ role: "user", text: "hi" }], sessionId: "x", ...request })) out.push(e);
  return out;
}

describe("FallbackProvider", () => {
  const chains = { "anthropic/claude-sonnet-5-5": ["gemini", "openai/gpt-5.5"], "*": ["haiku"] };

  it("moves to the next model when a request fails before any output, and the session logs it", async () => {
    const inner = new MultiProvider().queue("anthropic/claude-sonnet-5-5", { error: "529 overloaded_error: Overloaded" });
    const provider = new FallbackProvider(inner, { chains });
    const { session } = setup(provider);
    await session.prompt("hello");
    const events = session.events();
    expect(ofType(events, "model.fallback")).toEqual([
      expect.objectContaining({ from: "anthropic/claude-sonnet-5-5", to: "google/gemini-3.8-flash", reason: "overloaded" }),
    ]);
    const reply = ofType(events, "assistant.message").at(-1)!;
    expect(reply.model).toBe("google/gemini-3.8-flash");
    expect(reply.stopReason).toBe("stop");
    expect(reply.parts).toEqual([{ type: "text", text: "reply from google/gemini-3.8-flash" }]);
    expect(session.model).toBe(SONNET);
  });

  it("walks the chain past failing and unconfigured models", async () => {
    const inner = new MultiProvider()
      .queue("anthropic/claude-sonnet-5-5", { error: "fetch failed" })
      .queue("openai/gpt-5.5", { error: "HTTP 503 Service Unavailable" });
    inner.unconfigured.add("google/gemini-3.8-flash");
    const provider = new FallbackProvider(inner, { chains: { ...chains, "anthropic/claude-sonnet-5-5": ["gemini", "openai/gpt-5.5", "haiku"] } });
    const events = await collect(provider);
    const switches = events.flatMap((e) => (e.type === "switch" ? [e.event] : []));
    expect(switches).toEqual([
      { type: "model.fallback", from: "anthropic/claude-sonnet-5-5", to: "openai/gpt-5.5", reason: "network error" },
      { type: "model.fallback", from: "openai/gpt-5.5", to: "anthropic/claude-haiku-5-5", reason: "server error" },
    ]);
    const done = events.at(-1);
    expect(done?.type === "done" && done.result.model?.id).toBe("claude-haiku-5-5");
    expect(inner.requests.map((r) => r.model)).toEqual(["anthropic/claude-sonnet-5-5", "openai/gpt-5.5", "anthropic/claude-haiku-5-5"]);
  });

  it("never retries a failure after output started, a context error or a refusal", async () => {
    for (const b of [{ errorAfterText: "half a repl" }, { error: "prompt is too long: 210000 tokens > 200000 maximum" }, { error: "blocked", failure: "refusal" as const }]) {
      const inner = new MultiProvider().queue("anthropic/claude-sonnet-5-5", b);
      const events = await collect(new FallbackProvider(inner, { chains }));
      expect(events.some((e) => e.type === "switch")).toBe(false);
      const done = events.at(-1);
      expect(done?.type === "done" && done.result.stopReason).toBe("error");
      expect(inner.requests).toHaveLength(1);
    }
  });

  it("keeps the partial reply when a stream fails mid-answer, in the session too", async () => {
    const inner = new MultiProvider().queue("anthropic/claude-sonnet-5-5", { errorAfterText: "Partial" });
    const { session } = setup(new FallbackProvider(inner, { chains }));
    await session.prompt("hello");
    const reply = ofType(session.events(), "assistant.message").at(-1)!;
    expect(reply.model).toBe("anthropic/claude-sonnet-5-5");
    expect(reply.parts).toEqual([{ type: "text", text: "Partial" }]);
    expect(ofType(session.events(), "model.fallback")).toHaveLength(0);
  });

  it("skips a primary that failed in the last five minutes, says so once, and retries it after", async () => {
    let now = 1_000_000;
    const inner = new MultiProvider().queue("anthropic/claude-sonnet-5-5", { error: "429 rate_limit_error" });
    const provider = new FallbackProvider(inner, { chains, now: () => now });
    const { session } = setup(provider);
    await session.prompt("one");
    now += 60_000;
    await session.prompt("two");
    now += 60_000;
    await session.prompt("three");
    now += 5 * 60_000;
    await session.prompt("four");
    const events = session.events();
    const fallbacks = ofType(events, "model.fallback");
    expect(fallbacks.map((f) => f.reason)).toEqual(["rate-limited", "rate-limited 1 min ago"]);
    expect(ofType(events, "assistant.message").map((m) => m.model)).toEqual([
      "google/gemini-3.8-flash",
      "google/gemini-3.8-flash",
      "google/gemini-3.8-flash",
      "anthropic/claude-sonnet-5-5",
    ]);
  });

  it("uses the * chain, chains keyed by alias, and passes agent models straight through", async () => {
    const inner = new MultiProvider().queue("openai/gpt-5.5", { error: "socket hang up" });
    const provider = new FallbackProvider(inner, { chains: { sonnet: ["gemini"], "*": ["haiku"] } });
    expect(provider.chainFor(SONNET).map(modelRef)).toEqual(["google/gemini-3.8-flash"]);
    expect(provider.chainFor(GPT).map(modelRef)).toEqual(["anthropic/claude-haiku-5-5"]);
    expect(provider.chainFor(HAIKU)).toEqual([]);
    const events = await collect(provider, { model: GPT });
    const done = events.at(-1);
    expect(done?.type === "done" && done.result.model?.id).toBe("claude-haiku-5-5");
    expect(provider.chainFor(agentModel({ id: "opencode", name: "opencode" })).length).toBe(1);
  });

  it("passes key rotations through for the session to log", async () => {
    const inner = new MultiProvider().queue("anthropic/claude-sonnet-5-5", { rotate: true, text: "fine" });
    const { session } = setup(new FallbackProvider(inner, { chains: {} }));
    await session.prompt("hello");
    expect(ofType(session.events(), "auth.rotated")).toEqual([expect.objectContaining({ provider: "anthropic", from: "work", to: "personal", reason: "rate-limited" })]);
  });

  it("resolves roles and aliases through the resolver it is given", () => {
    const inner = new MultiProvider();
    const resolve = createModelResolver({ provider: inner, roles: { planner: "gemini" }, aliases: { fast: "openai/gpt-5.5" } });
    const provider = new FallbackProvider(inner, { chains: { "role:planner": ["fast"] }, resolve });
    expect(provider.resolveModel("role:planner")).toBe(GEMINI);
    expect(provider.resolveModel("fast")).toBe(GPT);
    expect(provider.chainFor(GEMINI)).toEqual([GPT]);
  });
});

describe("failure classes and notices", () => {
  it("reads the reason from the error text when the provider gives none", () => {
    const cases: [string, string][] = [
      ["fetch failed", "network"],
      ["Request timed out", "timeout"],
      ["HTTP 502 Bad Gateway", "server"],
      ['{"type":"overloaded_error"}', "overloaded"],
      ["429 Too Many Requests", "rate_limit"],
      ["insufficient_quota", "quota"],
      ["401 invalid x-api-key", "auth"],
      ["No API key for google. Set it in the environment", "no_credentials"],
      ["prompt is too long: 1 tokens > 0 maximum", "context"],
      ["400 invalid request: tools[0] is malformed", "other"],
    ];
    for (const [error, kind] of cases) expect(classifyFailure({ error }), error).toBe(kind);
    expect(classifyFailure({ error: "anything", failure: "refusal" })).toBe("refusal");
  });

  it("words switches the way the TUI shows them", () => {
    const names: Record<string, string> = { "anthropic/claude-sonnet-5-5": "Claude Sonnet 5.5", "google/gemini-3.8-flash": "Gemini 3.8 Flash" };
    expect(switchNotice({ type: "model.fallback", from: "anthropic/claude-sonnet-5-5", to: "google/gemini-3.8-flash", reason: "overloaded" }, (r) => names[r] ?? r)).toBe(
      "Claude Sonnet 5.5 failed (overloaded); using Gemini 3.8 Flash for this turn.",
    );
    expect(switchNotice({ type: "auth.rotated", provider: "anthropic", from: "work", to: "personal", reason: "rate-limited" })).toBe("Rate-limited on key `work`; switched to key `personal`.");
  });
});

describe("switching models mid-session", () => {
  it("switches at once when the conversation is short", async () => {
    const inner = new MultiProvider();
    const { session } = setup(inner);
    await session.prompt("hello");
    const result = await session.switchModel(GEMINI);
    expect(result).toEqual({ compacted: false });
    expect(session.model).toBe(GEMINI);
    const changed = ofType(session.events(), "model.changed").at(-1)!;
    expect(changed.model).toBe("google/gemini-3.8-flash");
    expect(changed.compacted).toBeUndefined();
    expect(inner.requests.some((r) => r.summary)).toBe(false);
  });

  it("compacts first with the current model when the conversation is long", async () => {
    const inner = new MultiProvider();
    const long = "word ".repeat(4_000);
    for (let i = 0; i < 6; i++) inner.queue("anthropic/claude-sonnet-5-5", { text: `${i}: ${long}` });
    // A small verbatim tail, so the summary replaces most of the history.
    const { session } = setup(inner, { context: { keepTail: 0.02 } });
    for (let i = 0; i < 6; i++) await session.prompt(`message ${i}`);
    const result = await session.switchModel(GEMINI);
    expect(result.compacted).toBe(true);
    expect(result.savedTokens).toBeGreaterThan(0);
    const events = session.events();
    expect(ofType(events, "context.compacted").map((c) => c.trigger)).toEqual(["model-switch"]);
    expect(inner.requests.find((r) => r.summary)?.model).toBe("anthropic/claude-sonnet-5-5");
    expect(ofType(events, "model.changed").at(-1)).toEqual(expect.objectContaining({ model: "google/gemini-3.8-flash", compacted: true }));
    expect(ofType(events, "notice").at(-1)?.text).toMatch(/^Compacted before switching to Gemini 3.8 Flash \(saved/);
    await session.prompt("next");
    expect(inner.requests.at(-1)?.model).toBe("google/gemini-3.8-flash");
  });

  it("still switches when compaction fails", async () => {
    const inner = new MultiProvider();
    const long = "word ".repeat(4_000);
    for (let i = 0; i < 6; i++) inner.queue("anthropic/claude-sonnet-5-5", { text: long });
    const failing: ModelProvider = {
      ...inner,
      listModels: () => inner.listModels(),
      resolveModel: (r) => inner.resolveModel(r),
      isConfigured: (m) => inner.isConfigured(m),
      async *stream(req) {
        const last = req.messages.at(-1);
        if (last?.role === "user" && last.text.includes("<context-management>")) {
          yield { type: "done", result: { parts: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, stopReason: "error", error: "500 server error" } };
          return;
        }
        yield* inner.stream(req);
      },
    };
    const { session } = setup(failing);
    for (let i = 0; i < 6; i++) await session.prompt(`message ${i}`);
    const result = await session.switchModel(GEMINI);
    expect(result).toEqual({ compacted: false });
    expect(session.model).toBe(GEMINI);
    const events = session.events();
    expect(ofType(events, "model.changed").at(-1)).toEqual(expect.objectContaining({ compacted: false }));
    expect(ofType(events, "notice").at(-1)?.text).toContain("reads the full history");
  });

  it("always compacts when switching to an agent backend, however short the conversation", async () => {
    const inner = new MultiProvider();
    const { session } = setup(inner);
    expect(await session.switchModel(HAIKU)).toEqual({ compacted: false }); // nothing to compact yet
    await session.prompt("hello");
    const result = await session.switchModel(agentModel({ id: "opencode", name: "opencode" }));
    expect(result.compacted).toBe(true);
    expect(ofType(session.events(), "context.compacted").map((c) => c.trigger)).toEqual(["model-switch"]);
  });

  it("keeps setModel working as before", async () => {
    const { session } = setup(new MultiProvider());
    session.setModel(GEMINI);
    expect(session.model).toBe(GEMINI);
    expect(ofType(session.events(), "model.changed").at(-1)).toEqual(expect.objectContaining({ model: "google/gemini-3.8-flash" }));
  });

  it("writes summaries with the summariser role's model when set", async () => {
    const inner = new MultiProvider();
    const { session } = setup(inner, { summariserModel: HAIKU });
    await session.prompt("hello");
    expect(await session.compact({ trigger: "manual" })).toBe(true);
    expect(inner.requests.find((r) => r.summary)?.model).toBe("anthropic/claude-haiku-5-5");
    expect(ofType(session.events(), "context.compacted")[0]?.model).toBe("anthropic/claude-haiku-5-5");
  });
});
