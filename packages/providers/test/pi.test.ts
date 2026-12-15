import { EventLog, Session } from "@fry/core";
import { describe, expect, it } from "vitest";
import { PiProvider } from "../src/index.js";

const provider = () => new PiProvider({ version: "test", demoTokensPerSecond: 1_000_000 });

describe("PiProvider", () => {
  it("resolves aliases, full refs and unique bare ids", () => {
    const p = provider();
    expect(p.resolveModel("sonnet")?.id).toBe("claude-sonnet-5-5");
    expect(p.resolveModel("gemini")?.provider).toBe("google");
    expect(p.resolveModel("anthropic/claude-opus-5-5")?.contextWindow).toBeGreaterThan(100_000);
    expect(p.resolveModel("claude-haiku-5-5")?.provider).toBe("anthropic");
    expect(p.resolveModel("not-a-model")).toBeUndefined();
  });

  it("reports the demo model as configured without a key", async () => {
    const p = provider();
    expect(await p.isConfigured(p.resolveModel("demo")!)).toBe(true);
  });

  it("streams the demo model through a session, keeping native messages for replay", async () => {
    const p = provider();
    const log = new EventLog(":memory:");
    const session = Session.create({ log, provider: p, model: p.resolveModel("demo")!, cwd: "/tmp", version: "test" });
    let deltas = 0;
    session.subscribe((e) => {
      if (e.type === "assistant.delta") deltas++;
    });
    await session.prompt("hello");
    await session.prompt("again");

    expect(deltas).toBeGreaterThan(10);
    const replies = session.events().filter((e) => e.type === "assistant.message");
    expect(replies).toHaveLength(2);
    for (const reply of replies) {
      if (reply.type !== "assistant.message") continue;
      expect(reply.stopReason).toBe("stop");
      expect(reply.native?.adapter).toBe("pi-ai");
      expect(reply.parts.map((x) => x.type)).toEqual(["thinking", "text"]);
      expect(reply.usage.output).toBeGreaterThan(0);
    }
    // The faux backend simulates prompt caching per session: the second turn reads the first from cache.
    const second = replies[1];
    expect(second?.type === "assistant.message" && second.usage.cacheRead).toBeGreaterThan(0);
    session.close();
  });

  it("ends with an error result, not an exception, when a key is missing", async () => {
    const p = provider();
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const events = [];
      for await (const e of p.stream({ model: p.resolveModel("sonnet")!, system: "x", messages: [{ role: "user", text: "hi" }], sessionId: "s" })) {
        events.push(e);
      }
      const last = events.at(-1);
      expect(last?.type).toBe("done");
      expect(last?.type === "done" && last.result.stopReason).toBe("error");
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });
});
