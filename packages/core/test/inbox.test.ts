import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, Session, type SessionEvent, type SessionOptions } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

// Phase 11 §2: messages sent while Fry works.
const open: Session[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

function setup(extra: Partial<SessionOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "fry-inbox-"));
  const provider = new ScriptedProvider();
  const opts: SessionOptions = { log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", snapshot: () => ({}), instructions: false, mode: "full", jobPollMs: 20, ...extra };
  const session = Session.create(opts);
  open.push(session);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { cwd, provider, session, opts, seen };
}

const until = async (what: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("it did not happen in time");
    await new Promise((r) => setTimeout(r, 5));
  }
};
const users = (s: Session) => s.events().flatMap((e) => (e.type === "user.message" ? [`${e.steer ? "steer" : "turn"}: ${e.text}`] : []));
const bash = (command: string) => ({ calls: [{ name: "bash", args: { command } }] });
const started = (seen: SessionEvent[]) => seen.some((e) => e.type === "tool.progress" || e.type === "tool.started");

describe("messages sent while Fry works", () => {
  it("steers at the next step, after the tool results, and says when it was sent", async () => {
    const { session, provider } = setup();
    provider.queue({ calls: [{ name: "bash", args: { command: "sleep 0.2; echo a" } }, { name: "bash", args: { command: "echo b; exit 3" } }] }, { text: "ok" });
    const done = session.prompt("build it");
    void session.prompt("use tabs");
    await done;
    expect(users(session)).toEqual(["turn: build it", "steer: use tabs"]);
    const sent = provider.requests[1]!.messages;
    expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "user"].slice(0, sent.length));
    const last = sent.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last)).toMatch(/<sent-while-working>.*carry on.*use tabs/);
    // One turn, not two.
    expect(session.events().filter((e) => e.type === "turn.ended")).toHaveLength(1);
  });

  it("keeps a message for the next turn until this one is over", async () => {
    const { session, provider } = setup();
    provider.queue(bash("true"), { text: "done" }, { text: "and that" });
    const done = session.prompt("first");
    void session.prompt("then this", { when: "next" });
    await done;
    expect(users(session)).toEqual(["turn: first", "turn: then this"]);
    expect(provider.requests).toHaveLength(3);
    expect(JSON.stringify(provider.requests[1])).not.toContain("then this");
  });

  it("gives waiting messages back when it is stopped, and sends none of them", async () => {
    const { session, provider } = setup();
    provider.queue(bash("sleep 5"), { text: "never" });
    const done = session.prompt("go");
    void session.prompt("one");
    void session.prompt("two", { when: "next" });
    expect(session.abort()).toEqual(["one", "two"]);
    await done;
    expect(users(session)).toEqual(["turn: go"]);
    expect(session.waiting).toEqual([]);
  });

  it("takes the last waiting message back", async () => {
    const { session, provider } = setup();
    provider.queue(bash("sleep 0.1"), { text: "ok" });
    const done = session.prompt("go");
    void session.prompt("keep");
    void session.prompt("tpyo");
    expect(session.takeBack()).toBe("tpyo");
    await done;
    expect(users(session)).toEqual(["turn: go", "steer: keep"]);
    expect(session.takeBack()).toBeUndefined();
  });

  it("gives back what was waiting when Fry stopped, once", async () => {
    const { session, provider, opts } = setup();
    provider.queue(bash("sleep 5"));
    void session.prompt("go");
    await until(() => users(session).length > 0);
    void session.prompt("one");
    void session.prompt("two");
    session.close();
    const again = Session.resume(session.id, opts);
    open.push(again);
    expect(again.takeLeftover()).toEqual(["one", "two"]);
    expect(again.takeLeftover()).toEqual([]);
    expect(users(again)).toEqual(["turn: go"]);
    again.close();
    expect(Session.resume(session.id, opts).takeLeftover()).toEqual([]);
  });

  it("now: a running command goes on in the background, and its end is reported", async () => {
    const { session, provider, seen, cwd } = setup();
    provider.queue(bash("echo start; sleep 0.6; echo end; touch finished"), { text: "answered" }, { text: "it ended" });
    const t0 = Date.now();
    const done = session.prompt("run the long thing");
    await until(() => started(seen) && seen.some((e) => e.type === "tool.progress"));
    void session.promptNow("what is 2+2?");
    await done;
    expect(Date.now() - t0).toBeLessThan(550);
    expect(users(session)).toEqual(["turn: run the long thing", "steer: what is 2+2?"]);
    const result = session.events().find((e) => e.type === "tool.result");
    expect(result).toMatchObject({ isError: false, content: expect.stringContaining("moved to the background as job1") });
    await until(() => session.events().some((e) => e.type === "job.finished"));
    const job = session.events().find((e) => e.type === "job.finished");
    expect(job).toMatchObject({ exitCode: 0, tail: "start\nend\n" });
    expect(readFileSync(join(cwd, "finished"), "utf8")).toBe("");
  });

  it("now: a reply being written is cut short, and the message starts the next turn", async () => {
    const { session, provider, seen } = setup();
    provider.queue({ text: "a long reply that goes on and on and on and on and on", delayMs: 10 }, { text: "4" });
    const done = session.prompt("talk");
    void session.prompt("later", { when: "next" });
    await until(() => seen.some((e) => e.type === "assistant.delta"));
    void session.promptNow("what is 2+2?");
    await done;
    expect(users(session)).toEqual(["turn: talk", "turn: what is 2+2?", "turn: later"]);
  });

  it("hands over waiting messages to the session it goes on in", async () => {
    const { session, provider, opts } = setup();
    provider.queue({ text: "hello" }, { text: "## Goal\nsummary" }, { text: "ok" });
    await session.prompt("hi");
    const before = session.id;
    const moving = session.handoff();
    void session.prompt("one more");
    await moving.catch(() => undefined);
    await until(() => !session.busy);
    const added = (id: string) => opts.log.events(id).filter((e) => e.type === "inbox.added").length;
    const removed = (id: string) => opts.log.events(id).filter((e) => e.type === "inbox.removed").length;
    expect(added(before)).toBe(removed(before));
    expect(added(session.id)).toBe(removed(session.id));
  });

  it("whatever the order of messages and tools, every request is one the providers accept", async () => {
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
    for (let round = 0; round < 12; round++) {
      const { session, provider, seen } = setup();
      for (let i = 0; i < 6; i++) provider.queue({ text: "x", calls: Array.from({ length: 1 + rand(3) }, () => ({ name: "bash", args: { command: ["true", "exit 2", "sleep 0.02"][rand(3)]! } })) });
      let n = 0;
      session.subscribe((e) => {
        if (!["tool.progress", "assistant.delta", "tool.result", "assistant.message"].includes(e.type) || rand(4) > 0 || n > 8) return;
        const text = `m${n++}`;
        const how = rand(5);
        if (how === 0) void session.promptNow(text);
        else if (how === 1) void session.prompt(text, { when: "next" });
        else if (how === 2 && session.takeBack() !== undefined) return;
        else if (how === 3 && n > 7) session.abort();
        else void session.prompt(text);
      });
      await session.prompt("go");
      await until(() => !session.busy);
      expect(session.waiting).toEqual([]);
      expect(seen.length).toBeGreaterThan(0);
      for (const { messages } of provider.requests) {
        const wanted = new Set<string>();
        for (const m of messages) {
          if (m.role === "tool") expect(wanted.delete((m as { callId: string }).callId)).toBe(true);
          else {
            // No message goes between a call and its result.
            expect([...wanted]).toEqual([]);
            if (m.role === "assistant") for (const p of m.parts) if (p.type === "toolCall") wanted.add(p.id);
          }
        }
        expect([...wanted]).toEqual([]);
      }
    }
    // Some 140 commands: Windows takes a while to start each.
  }, 40_000);
});
