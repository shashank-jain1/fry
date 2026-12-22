import { describe, expect, it } from "vitest";
import { EventLog, projectConversation, Session, type SessionEvent, type SessionOptions } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

function setup(provider = new ScriptedProvider(), snapshot: () => Record<string, string> = () => ({ cwd: "/repo", date: "2026-12-15" })) {
  const log = new EventLog(":memory:");
  const opts: SessionOptions = { log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot, instructions: false };
  const session = Session.create(opts);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { log, provider, session, seen, opts };
}

describe("Session", () => {
  it("logs a turn and streams deltas before the final message", async () => {
    const { session, provider, seen } = setup();
    provider.queue({ thinking: "let me think", text: "Hello there, friend." });
    await session.prompt("hi");

    expect(session.events().map((e) => e.type)).toEqual([
      "session.started",
      "context.snapshot",
      "user.message",
      "assistant.message",
      "turn.ended",
    ]);
    expect(session.events().at(-1)).toMatchObject({ type: "turn.ended", reason: "done" });
    const types = seen.map((e) => e.type);
    expect(types[0]).toBe("context.snapshot");
    expect(types.indexOf("assistant.started")).toBeLessThan(types.indexOf("assistant.delta"));
    expect(types.lastIndexOf("assistant.delta")).toBeLessThan(types.indexOf("assistant.message"));
    expect(types.at(-1)).toBe("turn.idle");

    const streamed = seen.filter((e) => e.type === "assistant.delta" && e.kind === "text").map((e) => (e as { text: string }).text).join("");
    expect(streamed).toBe("Hello there, friend.");
    const final = session.events().filter((e) => e.type !== "turn.ended").at(-1);
    expect(final?.type === "assistant.message" && final.parts).toEqual([
      { type: "thinking", text: "let me think" },
      { type: "text", text: "Hello there, friend." },
    ]);
  });

  it("rebuilds the request from the log, keeping the system prompt static", async () => {
    const { session, provider } = setup();
    provider.queue({ text: "first answer" }, { text: "second answer" });
    await session.prompt("one");
    await session.prompt("two");

    const [first, second] = provider.requests;
    expect(first!.system).toBe(second!.system);
    expect(first!.system).not.toMatch(/2026|\/repo/);
    expect(second!.messages).toEqual([
      { role: "user", text: "<environment>\ncwd: /repo\ndate: 2026-12-15\npermission mode: ask\n</environment>\n\none" },
      { role: "assistant", parts: [{ type: "text", text: "first answer" }], native: { adapter: "test", data: { id: 1 } } },
      { role: "user", text: "two" },
    ]);
    // The earlier part of the second request is byte-identical to the first: the cacheable prefix.
    expect(JSON.stringify(second!.messages[0])).toBe(JSON.stringify(first!.messages[0]));
  });

  it("sends a new environment snapshot only when it changes", async () => {
    let date = "2026-12-15";
    const { session, provider } = setup(undefined, () => ({ cwd: "/repo", date }));
    provider.queue({ text: "a" }, { text: "b" }, { text: "c" });
    await session.prompt("one");
    await session.prompt("two");
    date = "2026-12-16";
    await session.prompt("three");

    const snapshots = session.events().filter((e) => e.type === "context.snapshot");
    expect(snapshots).toHaveLength(2);
    const last = provider.requests.at(-1)!.messages.at(-1);
    expect(last).toEqual({ role: "user", text: "<environment>\ncwd: /repo\ndate: 2026-12-16\npermission mode: ask\n</environment>\n\nthree" });
  });

  it("queues messages sent while busy and runs them in order", async () => {
    const { session, provider, seen } = setup();
    provider.queue({ text: "slow reply", delayMs: 5 }, { text: "second" }, { text: "third" });
    const first = session.prompt("one");
    void session.prompt("two");
    void session.prompt("three");
    expect(session.queued).toEqual(["two", "three"]);
    await first;

    const users = session.events().filter((e) => e.type === "user.message").map((e) => (e.type === "user.message" ? e.text : ""));
    expect(users).toEqual(["one", "two", "three"]);
    expect(seen.filter((e) => e.type === "turn.queued")).toHaveLength(2);
    expect(seen.filter((e) => e.type === "turn.idle")).toHaveLength(1);
  });

  it("keeps partial work when interrupted and drops the queue", async () => {
    const { session, provider } = setup();
    provider.queue({ text: "a fairly long reply that will be cut off part way", delayMs: 2 }, { text: "never" });
    let aborted = false;
    session.subscribe((e) => {
      if (e.type === "assistant.delta" && !aborted) {
        aborted = true;
        session.abort();
      }
    });
    const running = session.prompt("one");
    void session.prompt("queued");
    await running;

    const final = session.events().filter((e) => e.type !== "turn.ended").at(-1);
    expect(final?.type).toBe("assistant.message");
    if (final?.type !== "assistant.message") return;
    expect(final.stopReason).toBe("aborted");
    const first = final.parts[0];
    expect(first?.type !== "toolCall" && first?.text.length).toBeGreaterThan(0);
    expect(session.events().filter((e) => e.type === "user.message")).toHaveLength(1);
  });

  it("records a provider failure as an error message instead of throwing", async () => {
    const { session, provider } = setup();
    provider.queue({ text: "this breaks", throwAfter: 1 });
    await session.prompt("one");
    const final = session.events().filter((e) => e.type !== "turn.ended").at(-1);
    expect(final?.type === "assistant.message" && [final.stopReason, final.error]).toEqual(["error", "connection reset"]);
  });

  it("does not stay unrestricted when a session is opened again", () => {
    const opts = { log: new EventLog(":memory:"), provider: new ScriptedProvider(), model: TEST_MODEL, cwd: "/tmp", version: "test", snapshot: () => ({}) };
    const session = Session.create({ ...opts, mode: "unrestricted" });
    expect(session.mode).toBe("unrestricted");
    session.close();
    expect(Session.resume(session.id, opts).mode).toBe("ask");
    expect(Session.resume(session.id, { ...opts, mode: "unrestricted" }).mode).toBe("unrestricted");
  });

  it("resumes from the log and continues the same conversation", async () => {
    const { session, provider, opts } = setup();
    provider.queue({ text: "remembered" }, { text: "still here" });
    await session.prompt("remember this");
    session.close();

    const resumed = Session.resume(session.id, opts);
    await resumed.prompt("do you?");
    const request = provider.requests.at(-1)!;
    expect(request.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(resumed.stats().turns).toBe(2);
  });

  it("tracks usage, context size and cache hit rate", async () => {
    const { session, provider } = setup();
    provider.queue({ text: "a" }, { text: "b" });
    await session.prompt("one");
    await session.prompt("two");
    const stats = session.stats();
    expect(stats.turns).toBe(2);
    expect(stats.total.output).toBe(40);
    expect(stats.total.cost).toBeCloseTo(0.002);
    expect(stats.cacheHitRate).toBeGreaterThan(0);
    expect(stats.contextTokens).toBeGreaterThan(0);
  });
});

describe("projectConversation", () => {
  it("drops empty failed replies and merges the user turns around them", () => {
    const base = { sessionId: "s", ts: 0 };
    const messages = projectConversation([
      { ...base, seq: 1, type: "user.message", text: "one" },
      { ...base, seq: 2, type: "assistant.message", model: "m", parts: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, stopReason: "error", durationMs: 1 },
      { ...base, seq: 3, type: "user.message", text: "two" },
    ]);
    expect(messages).toEqual([{ role: "user", text: "one\n\ntwo" }]);
  });
});
