import type { PermissionRequest, TodoItem, ToolCallPart } from "@fry/core";
import { type Color, colorToRgb, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { type ApprovalAnswer, ApprovalPanel } from "../src/approval.js";
import { PALETTE, Theme } from "../src/theme.js";
import { TodoPanel } from "../src/todos.js";
import { ToolCardView, type ToolResultInfo } from "../src/tools.js";

// These tests import the components directly, without @fry/core at runtime.

const theme = new Theme(PALETTE, "truecolor");
const plain = (lines: readonly string[]) => lines.map((l) => stripTerminalSequences(l).trimEnd());
const call = (name: string, args: Record<string, unknown>, id = "call_1"): ToolCallPart => ({ type: "toolCall", id, name, args });
const result = (r: Partial<ToolResultInfo> & { content?: string }): ToolResultInfo => ({ content: "", isError: false, durationMs: 12, ...r });
/** The escape sequence that sets a truecolor foreground. */
const fg = (color: Color) => {
  const { r, g, b } = colorToRgb(color);
  return `\x1b[38;2;${r};${g};${b}m`;
};

describe("ToolCardView", () => {
  it("draws a finished read as one line with the line count and duration", () => {
    const card = ToolCardView.fromLogged(theme, call("read", { path: "src/date.ts" }), result({ details: { path: "src/date.ts", lines: 84, total: 84, offset: 1 } }));
    const lines = plain(card.render(100));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^ ✓ read {2}src\/date\.ts · 84 lines +12ms$/);
    // The duration lines up at a fixed column on wide terminals.
    expect(lines[0]!.length).toBe(72);
  });

  it("says how much of a partial read was shown", () => {
    const card = ToolCardView.fromLogged(theme, call("read", { path: "big.ts", offset: 10, limit: 40 }), result({ details: { lines: 40, total: 900, offset: 10 } }));
    expect(plain(card.render(100))[0]).toContain("big.ts · 40 of 900 lines");
  });

  it("draws an edit with a coloured diff and line numbers", () => {
    const diff = {
      hunks: [
        [
          { kind: "context", oldNo: 40, newNo: 40, text: "export function parse(s) {" },
          { kind: "del", oldNo: 41, text: "  const d = new Date(s)" },
          { kind: "add", newNo: 41, text: "  const d = new Date(`${s}T00:00:00Z`)" },
          { kind: "add", newNo: 42, text: "  return d" },
        ],
      ],
      added: 2,
      removed: 1,
      truncated: false,
    };
    const card = ToolCardView.fromLogged(theme, call("edit", { path: "src/date.ts", old_string: "a", new_string: "b" }), result({ durationMs: 4, details: { path: "src/date.ts", replacements: 1, diff } }));
    const raw = card.render(100);
    const lines = plain(raw);
    expect(lines[0]).toMatch(/^ ✓ edit {2}src\/date\.ts · \+2 −1 +4ms$/);
    expect(lines.slice(1)).toEqual([
      "   │ 40   export function parse(s) {",
      "   │ 41 -   const d = new Date(s)",
      "   │ 41 +   const d = new Date(`${s}T00:00:00Z`)",
      "   │ 42 +   return d",
    ]);
    // Additions green, deletions red.
    expect(raw[2]).toContain(fg(PALETTE.error));
    expect(raw[3]).toContain(fg(PALETTE.success));
  });

  it("shows at most 12 diff lines and counts the rest", () => {
    const hunk = Array.from({ length: 30 }, (_, i) => ({ kind: "add", newNo: i + 1, text: `line ${i + 1}` }));
    const card = ToolCardView.fromLogged(theme, call("write", { path: "new.ts", content: "" }), result({ details: { path: "new.ts", created: true, lines: 30, diff: { hunks: [hunk], added: 30, removed: 0, truncated: false } } }));
    const lines = plain(card.render(100));
    expect(lines[0]).toContain("write new.ts · new · +30 −0");
    expect(lines).toHaveLength(1 + 12 + 1);
    expect(lines[12]).toBe("   │ 12 + line 12");
    expect(lines[13]).toBe("   │ … 18 more lines");
  });

  it("marks gaps between hunks", () => {
    const diff = {
      hunks: [[{ kind: "del", oldNo: 3, text: "a" }], [{ kind: "add", newNo: 90, text: "b" }]],
      added: 1,
      removed: 1,
    };
    const card = ToolCardView.fromLogged(theme, call("edit", { path: "x.ts" }), result({ details: { diff } }));
    expect(plain(card.render(80)).slice(1)).toEqual(["   │  3 - a", "   │    ⋮", "   │ 90 + b"]);
  });

  it("streams the last five lines of shell output while running, then shows the exit code on failure", () => {
    const card = new ToolCardView(theme, { callId: "c1", name: "bash" });
    card.setCall(call("bash", { command: "pnpm test" }, "c1"));
    expect(card.running).toBe(true);
    const first = plain(card.render(80))[0]!;
    card.tick();
    const second = plain(card.render(80))[0]!;
    expect(first).toMatch(/^ ⠋ bash {2}pnpm test$/);
    expect(second).toMatch(/^ ⠙ bash {2}pnpm test$/);

    card.appendProgress("one\ntwo\nthr");
    card.appendProgress("ee\nfour\nfive\nsix\nseven\n");
    expect(plain(card.render(80)).slice(1)).toEqual(["   │ three", "   │ four", "   │ five", "   │ six", "   │ seven"]);

    card.finish(result({ content: "ok 1\nok 2\nfail 3\n\n[exit code 1]", isError: true, durationMs: 3200, details: { command: "pnpm test", exitCode: 1, timedOut: false, interrupted: false } }));
    const done = plain(card.render(80));
    expect(done[0]).toMatch(/^ ✗ bash {2}pnpm test +3\.2s$/);
    expect(done.slice(1)).toEqual(["   │ ok 1", "   │ ok 2", "   │ fail 3", "   │ exit code 1"]);
  });

  it("keeps successful shell cards compact: short output only", () => {
    const short = ToolCardView.fromLogged(theme, call("bash", { command: "git status --short", description: "Check status" }), result({ content: " M src/a.ts", details: { exitCode: 0 } }));
    expect(plain(short.render(80))).toEqual([expect.stringMatching(/^ ✓ bash {2}Check status +12ms$/), "   │  M src/a.ts"]);

    const long = ToolCardView.fromLogged(theme, call("bash", { command: "pnpm build" }), result({ content: "1\n2\n3\n4\n5\n6", details: { exitCode: 0 } }));
    expect(plain(long.render(80))).toHaveLength(1);

    const quiet = ToolCardView.fromLogged(theme, call("bash", { command: "cd src" }), result({ content: "(no output)\n\nWorking directory is now /p/src.", details: { exitCode: 0 } }));
    expect(plain(quiet.render(80)).slice(1)).toEqual(["   │ Working directory is now /p/src."]);
  });

  it("describes timeouts and background jobs", () => {
    const slow = ToolCardView.fromLogged(theme, call("bash", { command: "sleep 999" }), result({ content: "(no output)\n\n[timed out after 120s]", isError: true, details: { exitCode: null, timedOut: true } }));
    expect(plain(slow.render(80)).slice(1)).toEqual(["   │ timed out"]);

    const bg = ToolCardView.fromLogged(theme, call("bash", { command: "pnpm dev", background: true }), result({ content: "Started", details: { background: true, jobId: "job1", logPath: "/tmp/x/job.log", exitCode: null } }));
    const lines = plain(bg.render(80));
    expect(lines[0]).toContain("pnpm dev · background");
    expect(lines[1]).toBe("   │ background job job1 · log /tmp/x/job.log");
  });

  it("shows the first line of an error in red", () => {
    const card = ToolCardView.fromLogged(theme, call("edit", { path: "a.ts" }), result({ content: "No match for old_string in a.ts.\nClosest lines:\n  12: foo", isError: true }));
    const raw = card.render(80);
    expect(plain(raw)).toEqual([expect.stringMatching(/^ ✗ edit {2}a\.ts +12ms$/), "   │ No match for old_string in a.ts."]);
    expect(raw[1]).toContain(fg(PALETTE.error));
  });

  it("labels grep, glob and todo calls", () => {
    const grep = ToolCardView.fromLogged(theme, call("grep", { pattern: "parseDte" }), result({ content: "No matches.", durationMs: 30, details: { matches: 0, files: 0, mode: "content", truncated: false } }));
    expect(plain(grep.render(80))[0]).toMatch(/^ ✓ grep {2}"parseDte" · no matches +30ms$/);
    const many = ToolCardView.fromLogged(theme, call("grep", { pattern: "TODO", path: "src" }), result({ details: { matches: 14, files: 3, mode: "content" } }));
    expect(plain(many.render(80))[0]).toContain('"TODO" in src · 14 matches · 3 files');

    const glob = ToolCardView.fromLogged(theme, call("glob", { pattern: "**/*.ts" }), result({ details: { count: 500, truncated: true } }));
    expect(plain(glob.render(80))[0]).toContain("**/*.ts · 500+ files");

    const todos = [
      { content: "Read the code", status: "completed" },
      { content: "Fix the date parser", status: "in_progress" },
      { content: "Run the tests", status: "pending" },
    ];
    const todo = ToolCardView.fromLogged(theme, call("todo", { todos }), result({ details: { todos } }));
    expect(plain(todo.render(80))).toEqual([expect.stringMatching(/^ ✓ todo {2}3 tasks · 1 done +12ms$/), "   │ ▸ Fix the date parser"]);
  });

  it("draws a call with no result as unfinished", () => {
    const card = ToolCardView.fromLogged(theme, call("bash", { command: "make" }), undefined);
    expect(plain(card.render(80))).toEqual([" ■ bash  make", "   │ did not finish"]);
  });

  it("starts with only a name and a spinner, and can show that it awaits approval", () => {
    const card = new ToolCardView(theme, { callId: "c9", name: "edit" });
    expect(plain(card.render(80))).toEqual([" ⠋ edit  …"]);
    card.setCall(call("edit", { path: "src/a.ts" }, "c9"));
    card.setAwaitingApproval(true);
    expect(plain(card.render(80))[0]).toBe(" ⠋ edit  src/a.ts · awaiting approval");
    card.setAwaitingApproval(false);
    expect(plain(card.render(80))[0]).toBe(" ⠋ edit  src/a.ts");
  });

  it("draws a live card, once finished, exactly like a replayed one", () => {
    const c = call("bash", { command: "pnpm test" }, "c2");
    const r = result({ content: "boom\n\n[exit code 2]", isError: true, durationMs: 1500, details: { exitCode: 2 } });
    const live = new ToolCardView(theme, { callId: "c2", name: "bash" });
    live.setCall(c);
    live.appendProgress("partial output\n");
    live.tick();
    live.tick();
    live.finish(r);
    const replayed = ToolCardView.fromLogged(theme, c, r);
    expect(live.render(90)).toEqual(replayed.render(90));
    live.spaced = true;
    expect(live.render(90)).toEqual(["", ...replayed.render(90)]);
  });

  it("never draws wider than the terminal", () => {
    const card = ToolCardView.fromLogged(theme, call("bash", { command: `echo ${"x".repeat(200)}` }), result({ content: "y".repeat(300), isError: true, details: { exitCode: 1 } }));
    for (const width of [20, 40, 80]) {
      for (const line of card.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
    expect(plain(card.render(40))[0]).toMatch(/^ ✗ bash {2}echo x+… {2}12ms$/);
  });
});

describe("TodoPanel", () => {
  const todos: TodoItem[] = [
    { content: "Read the code", status: "completed" },
    { content: "Fix the date parser", status: "in_progress" },
    { content: "Run the tests", status: "pending" },
  ];

  it("draws nothing while the list is empty", () => {
    const panel = new TodoPanel(theme);
    expect(panel.render(80)).toEqual([]);
    panel.update([], true);
    expect(panel.render(80)).toEqual([]);
  });

  it("shows done, current and pending items", () => {
    const panel = new TodoPanel(theme);
    panel.update(todos, true);
    const raw = panel.render(80);
    expect(plain(raw)).toEqual(["", " Tasks 1/3", "   ✓ Read the code", "   ▸ Fix the date parser", "   ○ Run the tests"]);
    expect(raw[2]).toContain("\x1b[9m"); // struck through
    expect(raw[3]).toContain("\x1b[1m"); // bold
  });

  it("folds to one line when everything is done and Fry is idle", () => {
    const panel = new TodoPanel(theme);
    const done = todos.map((t) => ({ ...t, status: "completed" as const }));
    panel.update(done, true);
    expect(plain(panel.render(80))).toHaveLength(5);
    panel.update(done, false);
    expect(plain(panel.render(80))).toEqual(["", " ✓ 3 tasks done"]);
  });

  it("shortens long lists, keeping what is left to do", () => {
    const many: TodoItem[] = Array.from({ length: 14 }, (_, i) => ({ content: `Task ${i + 1}`, status: i < 3 ? "completed" : i === 3 ? "in_progress" : "pending" }));
    const panel = new TodoPanel(theme);
    panel.update(many, true);
    const lines = plain(panel.render(80));
    expect(lines.slice(0, 4)).toEqual(["", " Tasks 3/14", "   ✓ 3 completed", "   ▸ Task 4"]);
    expect(lines.at(-1)).toBe("   … 2 more");
    expect(lines).toHaveLength(2 + 1 + 9 + 1);
  });
});

describe("ApprovalPanel", () => {
  const request: PermissionRequest = {
    callId: "call_7",
    tool: "bash",
    title: "$ pnpm add -D vitest",
    suggestedRule: "bash(pnpm add*)",
  };

  function panel(options: { now?: () => number; armDelayMs?: number } = {}) {
    const answers: [string, ApprovalAnswer][] = [];
    const p = new ApprovalPanel(theme, { armDelayMs: 0, ...options });
    p.onDecision = (id, a) => answers.push([id, a]);
    p.focused = true;
    p.show(request);
    return { p, answers };
  }

  it("draws the request in a box with three choices", () => {
    const { p } = panel();
    const lines = plain(p.render(64));
    expect(lines[0]).toMatch(/^╭─ Fry wants to run a command ─+╮$/);
    expect(lines).toContain("│ $ pnpm add -D vitest                                         │");
    expect(lines).toContain("│ › 1. Yes                                                     │");
    expect(lines).toContain('│   2. Yes, and allow "bash(pnpm add*)" for this session       │');
    expect(lines).toContain("│   3. No, and tell Fry what to do instead                     │");
    expect(lines.at(-1)).toMatch(/^╰─+╯$/);
    for (const line of p.render(64)) expect(visibleWidth(line)).toBe(64);
  });

  it("colours a diff preview and caps it at 15 lines", () => {
    const detail = ["- old line", "+ new line", ...Array.from({ length: 20 }, (_, i) => `  context ${i}`)].join("\n");
    const p = new ApprovalPanel(theme, { armDelayMs: 0 });
    p.show({ callId: "e1", tool: "edit", title: "Edit src/a.ts", detail, suggestedRule: "edit(src/a.ts)" });
    const raw = p.render(60);
    const lines = plain(raw);
    expect(lines[0]).toContain("Fry wants to edit a file");
    const minus = lines.findIndex((l) => l.includes("- old line"));
    expect(raw[minus]).toContain(fg(PALETTE.error));
    expect(raw[minus + 1]).toContain(fg(PALETTE.success));
    expect(lines.some((l) => l.includes("… 7 more lines"))).toBe(true);
    expect(lines.some((l) => l.includes("context 12"))).toBe(true);
    expect(lines.some((l) => l.includes("context 13"))).toBe(false);
  });

  it("allows once on enter", () => {
    const { p, answers } = panel();
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "allow-once" }]]);
    // A second key does nothing until the next request.
    p.handleInput("\r");
    expect(answers).toHaveLength(1);
  });

  it("offers no allow for the session at a review gate", () => {
    const answers: [string, ApprovalAnswer][] = [];
    const p = new ApprovalPanel(theme, { armDelayMs: 0 });
    p.onDecision = (id, a) => answers.push([id, a]);
    p.focused = true;
    p.show({ ...request, callId: "g1", tool: "live_act", title: 'Firefox: press "Send"', gate: "it sends a message" });
    const lines = plain(p.render(64));
    expect(lines.some((l) => l.includes("Fry always asks: it sends a message"))).toBe(true);
    expect(lines.some((l) => l.includes("for this session"))).toBe(false);
    expect(lines.some((l) => l.includes("2. No, and tell Fry what to do instead"))).toBe(true);
    // "3" is not an answer here; arrows wrap over two choices.
    p.handleInput("3");
    p.handleInput("\x1b[A");
    p.handleInput("\x1b[A");
    p.handleInput("\r");
    expect(answers).toEqual([["g1", { decision: "allow-once" }]]);
  });

  it("chooses with arrows or numbers, then confirms with enter", () => {
    const { p, answers } = panel();
    p.handleInput("\x1b[B");
    expect(plain(p.render(70)).some((l) => l.includes('› 2. Yes, and allow "bash(pnpm add*)"'))).toBe(true);
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "allow-session" }]]);

    const second = panel();
    second.p.handleInput("2");
    second.p.handleInput("1");
    // Up from the first goes round to the last: change the command; then no, then yes for the session.
    second.p.handleInput("\x1b[A");
    second.p.handleInput("\x1b[A");
    second.p.handleInput("\x1b[A");
    second.p.handleInput("\r");
    expect(second.answers).toEqual([["call_7", { decision: "allow-session" }]]);
  });

  it("lets the user change the command, and answers all that wait", () => {
    const { p, answers } = panel();
    p.handleInput("4");
    p.handleInput("\r");
    expect(plain(p.render(70)).some((l) => l.includes("↳ pnpm add"))).toBe(true);
    p.handleInput(" --dev");
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "allow-once", command: expect.stringMatching(/ --dev$/) }]]);
    let all = 0;
    const two = panel();
    two.p.onAllowAll = () => all++;
    two.p.show(two.p.current!, { index: 1, total: 2 });
    expect(plain(two.p.render(70)).some((l) => l.includes("5. Yes to all 2 that wait"))).toBe(true);
    two.p.handleInput("5");
    two.p.handleInput("\r");
    expect(all).toBe(1);
  });

  it("denies on esc", () => {
    const { p, answers } = panel();
    p.handleInput("\x1b");
    expect(answers).toEqual([["call_7", { decision: "deny" }]]);
  });

  it("takes feedback for option 3 in a one-line input", () => {
    const { p, answers } = panel();
    p.handleInput("3");
    p.handleInput("\r");
    expect(p.typingFeedback).toBe(true);
    expect(answers).toHaveLength(0);
    expect(plain(p.render(70)).some((l) => l.includes("↳ what should Fry do instead?"))).toBe(true);
    for (const ch of "use npm") p.handleInput(ch);
    expect(plain(p.render(70)).some((l) => l.includes("↳ use npm"))).toBe(true);
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "deny", feedback: "use npm" }]]);
  });

  it("goes back from the feedback input on esc, and denies without feedback on an empty line", () => {
    const { p, answers } = panel();
    p.handleInput("3");
    p.handleInput("\r");
    p.handleInput("x");
    p.handleInput("\x1b");
    expect(p.typingFeedback).toBe(false);
    expect(answers).toHaveLength(0);
    p.handleInput("\r");
    expect(p.typingFeedback).toBe(true);
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "deny" }]]);
  });

  it("ignores enter and numbers just after a request appears", () => {
    let now = 1000;
    const { p, answers } = panel({ now: () => now, armDelayMs: 300 });
    p.handleInput("\r");
    p.handleInput("3");
    expect(answers).toHaveLength(0);
    now += 300;
    p.handleInput("\r");
    expect(answers).toEqual([["call_7", { decision: "allow-once" }]]);
  });

  it("shows how many requests wait and resets for the next one", () => {
    const { p, answers } = panel();
    p.show(request, { index: 1, total: 3 });
    expect(plain(p.render(70))[0]).toContain("Fry wants to run a command (1 of 3)");
    p.handleInput("\x1b[B");
    p.show({ ...request, callId: "call_8" }, { index: 1, total: 2 });
    p.handleInput("\r");
    expect(answers).toEqual([["call_8", { decision: "allow-once" }]]);
  });
});

describe("prettyModel and the sizzle", () => {
  it("names models as people say them", async () => {
    const { prettyModel } = await import("../src/format.js");
    expect(prettyModel("claude-opus-5-5")).toBe("Opus 5.5");
    expect(prettyModel("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(prettyModel("claude-fable-5-2[1m]")).toBe("Fable 5.2");
    expect(prettyModel("gemini-3.8-flash")).toBe("Gemini 3.8 Flash");
    expect(prettyModel("opencode/big-pickle")).toBe("Big Pickle");
    expect(prettyModel("gpt-5")).toBe("GPT 5");
    expect(prettyModel("opus")).toBe("Opus");
  });

  it("animates bubbles in a six-cell pan, one column each", async () => {
    const { sizzle } = await import("../src/components.js");
    const theme = new Theme(PALETTE, "truecolor");
    const frames = [0, 1, 2, 3].map((f) => stripTerminalSequences(sizzle(theme, f)));
    for (const f of frames) expect(visibleWidth(f)).toBe(8);
    expect(new Set(frames).size).toBe(4);
  });
});

describe("StatusBar", () => {
  it("leads with the fry brand, then the agent and the model it uses", async () => {
    const { StatusBar } = await import("../src/components.js");
    const bar = new StatusBar(new Theme(PALETTE, "truecolor"));
    bar.update({ model: "agent/claude", modelName: "Claude Agent", modelDetail: "Opus 5.5", source: "agent", mode: "ask", contextTokens: 0, contextWindow: 0, cacheHitRate: 0.5, cost: 0.1, session: "ses_1" });
    const line = stripTerminalSequences(bar.render(120)[0]!);
    expect(line).toMatch(/^ fry  ◆ Claude Agent · Opus 5\.5  » ask/);
    expect(line).toContain("context kept by the agent");
  });
});
