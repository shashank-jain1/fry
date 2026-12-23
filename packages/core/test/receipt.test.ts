import { describe, expect, it } from "vitest";
import { joinProofs, type LoggedEvent, type LoggedEventData, receiptMarkdown, receiptOf, receiptText, type TurnProof } from "../src/index.js";

// Phase 16 §1 A: the receipt is written from the log, never from what the model says.

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 };
const log = (...events: LoggedEventData[]): LoggedEvent[] => events.map((e, i) => ({ ...e, id: `e${i}`, sessionId: "s", seq: i + 1, ts: 1000 * (i + 1) }) as LoggedEvent);
const user = (text: string): LoggedEventData => ({ type: "user.message", text });
const says = (text: string): LoggedEventData => ({ type: "assistant.message", model: "claude/haiku", parts: [{ type: "text", text }], usage, stopReason: "stop", durationMs: 1 });
const end: LoggedEventData = { type: "turn.ended", reason: "done" } as LoggedEventData;
const proof = (p: Partial<TurnProof>): TurnProof => ({ verdict: "checked", files: [{ path: "a.js", status: "modified", added: 2, removed: 1 }], added: 2, removed: 1, checks: [{ kind: "tests", command: "npm test", ok: true, passed: 3, by: "model" }], ...p });
const proved = (p: Partial<TurnProof>): LoggedEventData => ({ type: "turn.proof", proof: proof(p) });
const tool = (name: string, details: Record<string, unknown>, content = "", isError = false): LoggedEventData => ({ type: "tool.result", callId: "c1", name, content, details, isError, durationMs: 1 });

describe("the receipt", () => {
  it("is about the last work that changed something, and leaves talk out", () => {
    expect(receiptText(receiptOf(log(user("hi"), says("Hello."), end)))).toContain("Nothing in this session has changed");
    const events = log(user("first"), proved({}), end, user("fix it\n\n<file path=\"x\">long</file>"), says("All tests pass, 100 of them!"), proved({ verdict: "failed", checks: [{ kind: "tests", command: "npm test", ok: false, passed: 3, failed: 1, by: "model" }] }), end, user("thanks"), says("You're welcome."), end);
    const text = receiptText(receiptOf(events));
    expect(text).toMatch(/^✗ failing: 1 test/);
    expect(text).toContain("Asked\n  fix it\n");
    expect(text).toContain("M a.js  +2 −1");
    expect(text).toContain("✗ npm test  (3 passed, 1 failed)");
    expect(text).toContain("claude/haiku · 1 request · 3 s · $0.0100");
    // What the model says of itself is no evidence.
    expect(text).not.toContain("100 of them");
    const all = receiptOf(events, { all: true })!;
    expect(all.asked).toEqual(["first", "fix it", "thanks"]);
    expect(all.proof!.files).toEqual([{ path: "a.js", status: "modified", added: 4, removed: 2 }]);
  });

  it("does not let an old check speak for later code, but lets it stand after a change of documents", () => {
    const lint = { kind: "lint" as const, command: "npm run lint", ok: true, by: "model" as const };
    const later = joinProofs([proof({}), proof({ verdict: "unchecked", checks: [lint], files: [{ path: "b.js", status: "added", added: 1, removed: 0 }] })])!;
    expect(later.verdict).toBe("unchecked");
    expect(later.checks).toMatchObject([{ command: "npm test", stale: true }, { command: "npm run lint" }]);
    expect(later.checks[1]!.stale).toBeUndefined();
    const docs = joinProofs([proof({}), proof({ verdict: "no-code", checks: [], files: [{ path: "README.md", status: "added", added: 1, removed: 0 }] })])!;
    expect(docs.verdict).toBe("checked");
    expect(docs.checks[0]!.stale).toBeUndefined();
    expect(docs).toMatchObject({ added: 3, removed: 1 });
    // Made and taken away again: it is not there.
    const gone = joinProofs([proof({ files: [{ path: "t.js", status: "added", added: 1, removed: 0 }] }), proof({ files: [{ path: "t.js", status: "deleted", added: 0, removed: 1 }] })])!;
    expect(gone.files).toEqual([]);
  });

  const work = log(
    user("send the invoice to mia@example.com"),
    says("I will look."),
    tool("ask_user", { assumed: "2026", question: "Which year?" }),
    // Called by an agent, the same record comes with the agent's own.
    { type: "agent.tool", callId: "c5", title: "ask_user", kind: "other", status: "completed", fry: { name: "ask_user", details: { questions: [{ question: "Which file?", options: [{ label: "report.pdf" }, { label: "secret plan.pdf" }] }], answers: [{ choices: [1] }] } } },
    { type: "permission.decided", callId: "c2", name: "live_act", decision: "allow", by: "user" },
    { type: "permission.decided", callId: "c3", name: "bash", decision: "allow", by: "mode" },
    tool("live_act", { app: "mail", done: 2, did: ['fill in text "To"', 'press button "Save"'], saw: ['label "Saved | in <Drafts> @ada"'] }),
    tool("live_act", { app: "mail", done: 0, did: [], saw: [] }, "", true),
    end,
  );

  it("says what was done on the screen and seen there, what was assumed, and what the user decided", () => {
    const text = receiptText(receiptOf(work));
    expect(text).toMatch(/^No file was changed\./);
    expect(text).toContain('mail: 2 steps done, 1 time it did not go as meant\n    · fill in text "To"');
    expect(text).toContain('then seen: label "Saved | in <Drafts> @ada"');
    expect(text).toContain("Assumed\n  2026  (Which year?)");
    expect(text).toContain("You decided\n  Which file? → secret plan.pdf");
    expect(text).toContain("Asked for leave: you allowed 1.");
  });

  it("keeps what is private out of a pull request, and words from an app stay words", () => {
    const md = receiptMarkdown(receiptOf(work));
    expect(md).toContain("- Used in the app mail: 2 steps, 1 did not go as meant. Then seen: label \"Saved \\| in \\<Drafts\\> \\@ada\"");
    for (const secret of ["mia@example.com", "secret plan", "$0.0", "haiku"]) expect(md).not.toContain(secret);
    const code = receiptMarkdown(receiptOf(log(user("x"), proved({ checks: [{ kind: "tests", command: "npm test | tail `x`", ok: true, passed: 3, by: "model" }] }), end)));
    expect(code).toContain("| ✓ | `npm test \\| tail 'x'` | (3 passed) |");
    expect(code).toContain("<details><summary>1 file, +2 −1</summary>");
  });
});
