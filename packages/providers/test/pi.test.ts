import {
  type AssistantMessage,
  type FauxProviderHandle,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
  type Message,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { type ConversationMessage, EventLog, Session, type StreamEvent, type StreamRequest, type StreamResult, type ToolSchema } from "@fry/core";
import { describe, expect, it, vi } from "vitest";
import { PiProvider, type PiProviderOptions } from "../src/index.js";

const provider = (opts: Partial<PiProviderOptions> = {}) => new PiProvider({ version: "test", demoTokensPerSecond: 1_000_000, ...opts });

type Request = Partial<StreamRequest> & Pick<StreamRequest, "messages">;

async function collect(p: PiProvider, request: Request): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const e of p.stream({ model: p.resolveModel("demo")!, system: "x", sessionId: "s", ...request })) events.push(e);
  return events;
}

function resultOf(events: StreamEvent[]): StreamResult {
  const last = events.at(-1);
  if (last?.type !== "done") throw new Error("stream did not end with done");
  return last.result;
}

/** Spy on the request pi-ai receives. */
function piRequests(p: PiProvider) {
  return vi.spyOn((p as unknown as { models: MutableModels }).models, "streamSimple");
}

/** Replace the demo model's replies with scripted ones. */
function script(p: PiProvider, ...steps: FauxResponseStep[]): void {
  const internals = p as unknown as { demo: FauxProviderHandle; queueDemoReply: () => void };
  internals.queueDemoReply = () => {};
  internals.demo.setResponses(steps);
}

const toolCalls = (r: StreamResult) => r.parts.flatMap((x) => (x.type === "toolCall" ? [x] : []));
const hi: ConversationMessage = { role: "user", text: "hi" };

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
      const result = resultOf(await collect(p, { model: p.resolveModel("sonnet")!, messages: [hi] }));
      expect(result.stopReason).toBe("error");
      expect(result.error).toContain("anthropic");
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("passes tools to pi-ai as name, description and JSON Schema", async () => {
    const p = provider();
    const requests = piRequests(p);
    const tools: ToolSchema[] = [
      { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    ];
    await collect(p, { messages: [hi], tools });
    expect(requests.mock.calls[0]?.[1].tools).toEqual(tools);
    expect(requests.mock.calls[0]?.[2]).toMatchObject({ sessionId: "s", maxRetries: 3 });
  });

  it("streams tool calls: a start and a complete event for each, before done", async () => {
    const p = provider();
    script(
      p,
      fauxAssistantMessage(
        [fauxThinking("Two reads."), fauxText("Looking."), fauxToolCall("read", { path: "a.ts" }, { id: "c1" }), fauxToolCall("glob", { pattern: "*.ts" }, { id: "c2" })],
        { stopReason: "toolUse" },
      ),
    );
    const events = await collect(p, { messages: [hi] });
    const result = resultOf(events);

    expect(result.stopReason).toBe("toolUse");
    expect(result.native?.adapter).toBe("pi-ai");
    expect(result.parts).toEqual([
      { type: "thinking", text: "Two reads." },
      { type: "text", text: "Looking." },
      { type: "toolCall", id: "c1", name: "read", args: { path: "a.ts" } },
      { type: "toolCall", id: "c2", name: "glob", args: { pattern: "*.ts" } },
    ]);
    const kinds = events.filter((e) => e.type.startsWith("toolcall")).map((e) => (e.type === "toolcall" ? `end:${e.call.id}` : e.type === "toolcall.start" ? `start:${e.id}:${e.name}` : ""));
    expect(kinds).toEqual(["start:c1:read", "end:c1", "start:c2:glob", "end:c2"]);
    expect(events.find((e) => e.type === "toolcall")).toEqual({ type: "toolcall", call: toolCalls(result)[0] });
    expect(events.findIndex((e) => e.type === "done")).toBe(events.length - 1);
  });

  it("sends tool calls and results back, and the model sees the results", async () => {
    const p = provider();
    const seen: Message[][] = [];
    script(
      p,
      fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }, { id: "c1" })], { stopReason: "toolUse" }),
      (context) => {
        seen.push(context.messages);
        const result = context.messages.find((m) => m.role === "toolResult");
        return fauxAssistantMessage(result?.role === "toolResult" && result.content[0]?.type === "text" ? `Saw: ${result.content[0].text}` : "Saw nothing");
      },
    );
    const first = resultOf(await collect(p, { messages: [hi] }));
    const messages: ConversationMessage[] = [
      hi,
      { role: "assistant", parts: first.parts, ...(first.native ? { native: first.native } : {}) },
      { role: "tool", callId: "c1", name: "read", content: "1\thello", isError: false },
    ];
    const second = resultOf(await collect(p, { messages }));

    expect(second.stopReason).toBe("stop");
    expect(second.parts).toEqual([{ type: "text", text: "Saw: 1\thello" }]);
    const sent = seen[0]!;
    expect(sent.find((m) => m.role === "assistant")).toMatchObject({ content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }] });
    expect(sent.find((m) => m.role === "toolResult")).toEqual({
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      content: [{ type: "text", text: "1\thello" }],
      isError: false,
      timestamp: 0,
    });
  });

  it("converts an assistant message without a native copy to text and tool calls", async () => {
    const p = provider();
    const requests = piRequests(p);
    script(p, fauxAssistantMessage("ok"));
    const messages: ConversationMessage[] = [
      hi,
      {
        role: "assistant",
        parts: [
          { type: "thinking", text: "unsigned" },
          { type: "text", text: "Reading." },
          { type: "toolCall", id: "x1", name: "read", args: { path: "b.ts" } },
        ],
      },
      { role: "tool", callId: "x1", name: "read", content: "b.ts does not exist.", isError: true },
    ];
    const result = resultOf(await collect(p, { messages }));

    expect(result.stopReason).toBe("stop");
    const sent = requests.mock.calls[0]![1].messages;
    expect(sent[1]).toMatchObject({
      role: "assistant",
      provider: "demo",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Reading." },
        { type: "toolCall", id: "x1", name: "read", arguments: { path: "b.ts" } },
      ],
    });
    expect(sent[2]).toMatchObject({ role: "toolResult", toolCallId: "x1", isError: true });
  });

  it("keeps only finished tool calls from an aborted reply, with a native copy that replays", async () => {
    const p = provider();
    script(
      p,
      fauxAssistantMessage(
        [fauxThinking("Unsigned thinking."), fauxText("Working."), fauxToolCall("read", { path: "a.ts" }, { id: "c1" }), fauxToolCall("bash", { command: "x".repeat(400) }, { id: "c2" })],
        { stopReason: "toolUse" },
      ),
    );
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    for await (const e of p.stream({ model: p.resolveModel("demo")!, system: "x", sessionId: "s", messages: [hi], signal: controller.signal })) {
      events.push(e);
      if (e.type === "toolcall" && e.call.id === "c1") controller.abort();
    }
    const result = resultOf(events);

    expect(result.stopReason).toBe("aborted");
    expect(events.some((e) => e.type === "toolcall.start" && e.id === "c2")).toBe(true);
    expect(events.some((e) => e.type === "toolcall" && e.call.id === "c2")).toBe(false);
    // Unsigned thinking and the unfinished call are dropped; parts match the native copy.
    expect(result.parts).toEqual([
      { type: "text", text: "Working." },
      { type: "toolCall", id: "c1", name: "read", args: { path: "a.ts" } },
    ]);
    const native = result.native?.data as AssistantMessage;
    expect(native.content).toEqual([
      { type: "text", text: "Working." },
      { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
    ]);
    // pi-ai skips aborted messages on replay, so the copy is marked as a tool-use reply.
    expect(native.stopReason).toBe("toolUse");
  });

  it("drops the native copy of an aborted reply that has nothing replayable", async () => {
    const p = provider();
    script(p, fauxAssistantMessage([fauxThinking("thinking ".repeat(100)), fauxText("never sent")]));
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    for await (const e of p.stream({ model: p.resolveModel("demo")!, system: "x", sessionId: "s", messages: [hi], signal: controller.signal })) {
      events.push(e);
      if (e.type === "thinking") controller.abort();
    }
    const result = resultOf(events);
    expect(result.stopReason).toBe("aborted");
    expect(result.native).toBeUndefined();
    expect(result.parts.map((x) => x.type)).toEqual(["thinking"]);
  });

  it("uses a stored key only when the environment has none, and turns a throw into an error result", async () => {
    const saved = process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    try {
      const ref = "openrouter/anthropic/claude-sonnet-5.5";
      const keyless = provider();
      expect(await keyless.isConfigured(keyless.resolveModel(ref)!)).toBe(false);

      const p = provider({ apiKey: (id) => (id === "openrouter" ? "sk-stored" : undefined) });
      const model = p.resolveModel(ref)!;
      expect(await p.isConfigured(model)).toBe(true);

      // No network in tests: pi-ai's entry point is replaced by one that throws synchronously.
      const requests = piRequests(p).mockImplementation(() => {
        throw new Error("offline");
      });
      const result = resultOf(await collect(p, { model, messages: [hi] }));
      expect(result).toMatchObject({ stopReason: "error", error: "offline" });
      expect(requests.mock.calls[0]?.[2]).toMatchObject({ apiKey: "sk-stored", maxRetries: 3 });

      process.env.OPENROUTER_API_KEY = "sk-env";
      await collect(p, { model, messages: [hi] });
      expect(requests.mock.calls[1]?.[2]?.apiKey).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  });

  it("runs the demo model's tool tour, one step per call, driven by the tool results", async () => {
    const p = provider();
    const chat = resultOf(await collect(p, { messages: [hi] }));
    expect(chat.parts.map((x) => x.type)).toEqual(["thinking", "text"]);
    expect(chat.stopReason).toBe("stop");

    const messages: ConversationMessage[] = [{ role: "user", text: "<environment>\ncwd: /tmp\n</environment>\n\nWhat's in this repo?" }];
    const step = async (results: Record<string, string>) => {
      const result = resultOf(await collect(p, { messages, sessionId: "tour" }));
      expect(result.parts[0]?.type).toBe("thinking");
      messages.push({ role: "assistant", parts: result.parts, ...(result.native ? { native: result.native } : {}) });
      for (const call of toolCalls(result)) {
        messages.push({ role: "tool", callId: call.id, name: call.name, content: results[call.name] ?? "", isError: false });
      }
      return result;
    };
    const statuses = (r: StreamResult) => (toolCalls(r).find((c) => c.name === "todo")?.args.todos as { status: string }[]).map((t) => t.status);

    const one = await step({ glob: "src/main.ts\npackage.json\nREADME.md", bash: " M src/main.ts\n?? notes.txt", todo: "Updated." });
    expect(one.stopReason).toBe("toolUse");
    expect(toolCalls(one).map((c) => c.name)).toEqual(["todo", "glob", "bash"]);
    expect(statuses(one)).toEqual(["in_progress", "pending", "pending"]);
    expect(toolCalls(one)[1]?.args).toEqual({ pattern: "*" });
    expect(toolCalls(one)[2]?.args).toEqual({ command: "git status --short 2>/dev/null || ls", description: "Check the working tree" });

    const two = await step({ read: "1\t# Fry\n2\t\n3\tA coding agent.", todo: "Updated." });
    expect(toolCalls(two).map((c) => c.name)).toEqual(["todo", "read"]);
    expect(statuses(two)).toEqual(["completed", "in_progress", "pending"]);
    expect(toolCalls(two)[1]?.args).toEqual({ path: "README.md" });

    const three = await step({ todo: "Updated." });
    expect(toolCalls(three).map((c) => c.name)).toEqual(["todo"]);
    expect(statuses(three)).toEqual(["completed", "completed", "completed"]);
    const summary = three.parts.find((x) => x.type === "text")?.text ?? "";
    expect(summary).toContain("3 files");
    expect(summary).toContain("**Fry**");
    expect(summary).toContain("2 uncommitted changes");

    const four = await step({});
    expect(four.stopReason).toBe("stop");
    expect(four.parts.map((x) => x.type)).toEqual(["thinking", "text"]);
  });

  it("keeps the demo tour going when a tool fails", async () => {
    const p = provider();
    const messages: ConversationMessage[] = [{ role: "user", text: "look around" }];
    const step = async (results: Record<string, [string, boolean]>) => {
      const result = resultOf(await collect(p, { messages }));
      messages.push({ role: "assistant", parts: result.parts, ...(result.native ? { native: result.native } : {}) });
      for (const call of toolCalls(result)) {
        const [content, isError] = results[call.name] ?? ["", false];
        messages.push({ role: "tool", callId: call.id, name: call.name, content, isError });
      }
      return result;
    };
    await step({ glob: ["ripgrep (rg) is not installed.", true], bash: ["(no output)", false] });
    const two = await step({ read: ["README.md does not exist.", true] });
    expect(toolCalls(two).find((c) => c.name === "read")?.args).toEqual({ path: "README.md" });
    const three = await step({});
    const summary = three.parts.find((x) => x.type === "text")?.text ?? "";
    expect(summary).toContain("`glob` could not run here: ripgrep (rg) is not installed.");
    expect(summary).toContain("`README.md` could not be read");
    expect(summary).toContain("working tree is clean");
  });
});
