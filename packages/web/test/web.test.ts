import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, type LoggedEvent, Session } from "../../core/src/index.js";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { parseAnsi, stripAnsi } from "../src/ansi.js";
import { inlineText, parseInline, parseMarkdown, safeHref } from "../src/md.js";
import { formatCost, formatDuration, formatTokens, toolTitle, TranscriptModel } from "../src/model.js";

describe("markdown", () => {
  it("parses blocks", () => {
    const blocks = parseMarkdown("# Title\n\nSome *text* and **bold**.\n\n- one\n- [x] two\n\n1. first\n2. second\n\n> quoted\n\n---\n\n```ts\nconst a = 1;\n```");
    expect(blocks.map((b) => b.t)).toEqual(["h", "p", "list", "list", "quote", "hr", "code"]);
    const list = blocks[2] as Extract<(typeof blocks)[number], { t: "list" }>;
    expect(list.items[1]).toMatchObject({ task: true, done: true });
    const ordered = blocks[3] as Extract<(typeof blocks)[number], { t: "list" }>;
    expect(ordered).toMatchObject({ ordered: true, start: 1 });
    expect(blocks[6]).toEqual({ t: "code", lang: "ts", v: "const a = 1;" });
  });

  it("keeps an unclosed fence open while a reply streams", () => {
    const blocks = parseMarkdown("Here:\n\n```js\nlet x =");
    expect(blocks.at(-1)).toMatchObject({ t: "code", lang: "js", v: "let x =", open: true });
  });

  it("parses GFM tables with alignment", () => {
    const [table] = parseMarkdown("| a | b | c |\n|:--|:-:|--:|\n| 1 | `x|y` | 3 |");
    expect(table).toMatchObject({ t: "table", align: ["left", "center", "right"] });
    const t = table as Extract<typeof table, { t: "table" }>;
    expect(t.rows).toHaveLength(1);
    expect(inlineText(t.head[1]!)).toBe("b");
  });

  it("parses inline marks, links and code", () => {
    const nodes = parseInline("a `code` *em* ~~gone~~ [site](https://example.com) <https://x.org> www and https://y.org/z.");
    const kinds = nodes.map((n) => n.t);
    expect(kinds).toContain("code");
    expect(kinds).toContain("em");
    expect(kinds).toContain("del");
    expect(nodes.filter((n) => n.t === "link").map((n) => (n as { href: string }).href)).toEqual(["https://example.com", "https://x.org", "https://y.org/z"]);
  });

  it("never makes a link of an unsafe scheme", () => {
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("data:text/html,hi")).toBeUndefined();
    expect(safeHref(" https://ok.example ")).toBe("https://ok.example");
    const nodes = parseInline("[click](javascript:alert(1))");
    expect(nodes.some((n) => n.t === "link")).toBe(false);
    expect(inlineText(nodes)).toContain("click");
  });

  it("shows images as links, never loads them", () => {
    const nodes = parseInline("![a cat](https://example.com/cat.png)");
    expect(nodes[0]).toEqual({ t: "image", href: "https://example.com/cat.png", alt: "a cat" });
  });

  it("keeps HTML as text", () => {
    const [p] = parseMarkdown("<script>alert(1)</script>");
    expect(p).toMatchObject({ t: "p" });
    expect(inlineText((p as { c: Parameters<typeof inlineText>[0] }).c)).toBe("<script>alert(1)</script>");
  });
});

describe("ansi", () => {
  it("splits colours and styles into runs", () => {
    const runs = parseAnsi("plain \x1b[1;31mred bold\x1b[0m \x1b[38;5;208morange\x1b[39m \x1b[48;2;1;2;3mbg\x1b[0m");
    expect(runs.find((r) => r.text === "red bold")).toMatchObject({ fg: 1, bold: true });
    expect(runs.find((r) => r.text === "orange")?.fg).toMatch(/^rgb\(/);
    expect(runs.find((r) => r.text === "bg")?.bg).toBe("rgb(1,2,3)");
    expect(runs.map((r) => r.text).join("")).toBe("plain red bold orange bg");
  });

  it("drops other escapes and handles carriage returns", () => {
    expect(stripAnsi("\x1b]0;title\x07a\x1b[2Kb\x1b[?25l")).toBe("ab");
    expect(runsText(parseAnsi("10%\r50%\r100%\ndone"))).toBe("100%\ndone");
  });
});

function runsText(runs: { text: string }[]): string {
  return runs.map((r) => r.text).join("");
}

describe("formatting", () => {
  it("formats numbers for the status bar", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12_400)).toMatch(/^12(\.4)?k$/);
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.1234)).toMatch(/^\$0\.12/);
    expect(formatDuration(1500)).toMatch(/1\.5s|2s/);
    expect(toolTitle("bash", { command: "ls -la" })).toContain("ls -la");
    expect(toolTitle("read", { path: "src/a.ts" })).toContain("src/a.ts");
  });
});

describe("transcript model", () => {
  it("shows what was checked, with the files and commands to unfold", () => {
    const model = new TranscriptModel();
    const at = { sessionId: "s", ts: 1 };
    const proof = { verdict: "checked" as const, files: [{ path: "a.js", status: "modified" as const, added: 2, removed: 1 }], added: 2, removed: 1, checks: [{ kind: "tests" as const, command: "npm test", ok: true, by: "model" as const }] };
    model.applyLogged({ ...at, seq: 1, type: "work.returned", reason: "proof", text: "Run them." });
    model.applyLogged({ ...at, seq: 2, type: "turn.proof", proof, line: { tone: "good", text: "✓ checked: tests · 1 file, +2 −1" } });
    expect(model.items).toMatchObject([
      { kind: "marker", text: "Not checked yet, so Fry sent it back" },
      { kind: "proof", tone: "good", text: "✓ checked: tests · 1 file, +2 −1", detail: "M a.js  +2 −1\n\n✓ npm test" },
    ]);
  });

  it("lists helpers from the session, or from the log when it is only watched", () => {
    const model = new TranscriptModel();
    const at = { sessionId: "s", ts: 1000 };
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.02 };
    const start = { agent: "general", prompt: "p", fork: false, wait: false };
    const events: Record<string, unknown>[] = [
      { type: "helper.started", id: "t1", description: "do a", ...start },
      { type: "helper.started", id: "t2", description: "do b", ...start },
      { type: "helper.working", id: "t1", childId: "ses_1", model: "m" },
      { type: "helper.ended", id: "t1", agent: "general", description: "do a", usage, ts: 13_000, end: { status: "failed", report: "", changes: [{ path: "a", status: "modified", added: 1, removed: 0 }], kept: { branch: "fry/x/t1", base: "b" } } },
      { type: "user.message", text: "[Helper t1 finished. What came back is above.]" },
      { type: "user.message", text: "[Helper t1 finished, I think.]" },
    ];
    events.forEach((e, i) => model.applyLogged({ ...at, seq: i + 1, ...e } as unknown as LoggedEvent));
    expect(model.items.map((i) => ("text" in i ? i.text : ""))).toEqual(["t1 (do a) failed · 1 file not brought in", "[Helper t1 finished, I think.]"]);
    expect(model.subagents()).toMatchObject([
      { id: "t1", status: "error", childId: "ses_1", can: ["take", "send", "drop"], progress: "1 file not brought in · 12.0s · $0.02" },
      { id: "t2", status: "waiting", can: ["send", "stop"] },
    ]);
    const live = { id: "t3", agent: "explore", description: "look", status: "running" as const, startedAt: 0, cost: 0, now: "grep x" };
    expect(model.subagents([live])).toMatchObject([{ id: "t3", status: "running", progress: "grep x", can: ["send", "stop"] }]);
  });

  const cleanup: (() => void)[] = [];
  afterEach(() => {
    for (const c of cleanup.splice(0)) c();
  });

  async function run(scripts: Parameters<ScriptedProvider["queue"]>, prompts: string[]) {
    const dir = mkdtempSync(join(tmpdir(), "fry-web-"));
    writeFileSync(join(dir, "notes.txt"), "hello\n");
    const log = new EventLog(":memory:");
    const provider = new ScriptedProvider().queue(...scripts);
    const session = Session.create({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, jobPollMs: 0, mode: "full" });
    cleanup.push(() => {
      session.close();
      log.close();
      rmSync(dir, { recursive: true, force: true });
    });
    for (const p of prompts) await session.prompt(p);
    return { events: log.events(session.id) as LoggedEvent[], session, log };
  }

  it("draws a conversation from the log", async () => {
    const { events, session } = await run(
      [{ thinking: "Let me look.", text: "Reading it.", calls: [{ name: "read", args: { path: "notes.txt" } }] }, { text: "It says **hello**." }],
      ["What is in notes.txt?"],
    );
    const model = new TranscriptModel();
    model.reset(session.id);
    for (const e of events) model.applyLogged(e);
    const kinds = model.items.filter((i) => i.kind !== "marker").map((i) => i.kind);
    expect(kinds[0]).toBe("user");
    expect(kinds).toContain("tool");
    const tool = model.items.find((i) => i.kind === "tool");
    expect(tool).toMatchObject({ name: "read", status: "done" });
    const replies = model.items.filter((i) => i.kind === "assistant");
    expect(replies[0]).toMatchObject({ text: "Reading it.", thinking: "Let me look.", streaming: false });
    expect(replies.at(-1)).toMatchObject({ text: "It says **hello**." });
    // The tool card sits under the reply that called it.
    expect(model.items.indexOf(tool!)).toBe(model.items.indexOf(replies[0]!) + 1);
    // Replaying the same events changes nothing.
    const count = model.items.length;
    for (const e of events) model.applyLogged(e);
    expect(model.items).toHaveLength(count);
  });

  it("joins streamed text with the logged reply", () => {
    const model = new TranscriptModel();
    model.reset("s");
    model.applyLogged({ type: "user.message", seq: 1, ts: 1, sessionId: "s", text: "hi" } as LoggedEvent);
    model.applyDelta("text", "Hel");
    model.applyDelta("text", "lo");
    const streaming = model.items.at(-1);
    expect(streaming).toMatchObject({ kind: "assistant", text: "Hello", streaming: true });
    model.applyLogged({ type: "assistant.message", seq: 2, ts: 2, sessionId: "s", model: "test/scripted", parts: [{ type: "text", text: "Hello there" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 }, durationMs: 5 } as unknown as LoggedEvent);
    const replies = model.items.filter((i) => i.kind === "assistant");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: "Hello there", streaming: false });
  });

  it("hides rewound messages and brings them back on redo", () => {
    const model = new TranscriptModel();
    model.reset("s");
    const user = (seq: number, text: string) => ({ type: "user.message", seq, ts: seq, sessionId: "s", text }) as LoggedEvent;
    model.applyLogged(user(1, "one"));
    model.applyLogged(user(2, "two"));
    model.applyLogged(user(3, "three"));
    model.applyLogged({ type: "conversation.rewound", seq: 4, ts: 4, sessionId: "s", toSeq: 1, conversation: true, files: false } as unknown as LoggedEvent);
    expect(model.items.filter((i) => i.hiddenBy === undefined).map((i) => (i as { text: string }).text)).toEqual(["one"]);
    model.applyLogged({ type: "conversation.restored", seq: 5, ts: 5, sessionId: "s", rewindSeq: 4 } as unknown as LoggedEvent);
    expect(model.items.filter((i) => i.hiddenBy === undefined)).toHaveLength(3);
  });

  it("reports what changed for keyed redraws", () => {
    const model = new TranscriptModel();
    model.reset("s");
    expect(model.takeChanges().has("*")).toBe(true);
    model.applyLogged({ type: "user.message", seq: 1, ts: 1, sessionId: "s", text: "hi" } as LoggedEvent);
    expect([...model.takeChanges()]).toEqual(["u:1"]);
    expect(model.takeChanges().size).toBe(0);
  });
});
