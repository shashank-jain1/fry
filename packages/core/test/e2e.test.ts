import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, Redactor, Session } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const FIXTURE = resolve(import.meta.dirname, "../../../fixtures/seeded-bug");

/**
 * The Phase 1 goal with a scripted model: find the bug in a real project, fix it with the
 * real tools, and prove it with the project's own tests. Real models run the same task
 * without a script (see the phase doc).
 */
describe("seeded bug, scripted model", () => {
  it("runs the tests, reads the code, fixes it and re-runs the tests", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fry-e2e-"));
    cpSync(FIXTURE, cwd, { recursive: true });
    const provider = new ScriptedProvider();
    const session = Session.create({
      log: new EventLog(":memory:"),
      provider,
      model: TEST_MODEL,
      cwd,
      version: "test",
      instructions: false,
      spillRoot: join(cwd, ".spill"),
      redactor: new Redactor({}),
    });
    const approvals: string[] = [];
    session.subscribe((e) => {
      if (e.type === "permission.requested") {
        approvals.push(e.request.title);
        session.respond(e.request.callId, { decision: "allow-once" });
      }
    });

    provider.queue(
      {
        text: "Running the tests first.",
        calls: [
          { name: "todo", args: { todos: [{ content: "Reproduce", status: "in_progress" }, { content: "Fix", status: "pending" }, { content: "Verify", status: "pending" }] } },
          { name: "bash", args: { command: "node --test", description: "Run the tests" } },
          { name: "glob", args: { pattern: "*.js" } },
        ],
      },
      { calls: [{ name: "read", args: { path: "stats.js" } }] },
      { text: "The loop skips index 0.", calls: [{ name: "edit", args: { path: "stats.js", old_string: "let i = 1;", new_string: "let i = 0;" } }] },
      { calls: [{ name: "bash", args: { command: "node --test" } }] },
      {
        calls: [{ name: "todo", args: { todos: [{ content: "Reproduce", status: "completed" }, { content: "Fix", status: "completed" }, { content: "Verify", status: "completed" }] } }],
      },
      { text: "Fixed: `sum` started at index 1. All three tests pass now." },
    );
    await session.prompt("The tests fail. Find the bug and fix it.");

    expect(readFileSync(join(cwd, "stats.js"), "utf8")).toContain("let i = 0;");
    const results = session.events().filter((e) => e.type === "tool.result");
    const bashRuns = results.filter((e) => e.type === "tool.result" && e.name === "bash");
    expect(bashRuns.map((e) => e.type === "tool.result" && e.isError)).toEqual([true, false]);
    expect(bashRuns[0]?.type === "tool.result" && bashRuns[0].content).toMatch(/fail 2|# fail/);
    expect(results.find((e) => e.type === "tool.result" && e.name === "glob")?.type === "tool.result").toBe(true);
    expect(approvals).toEqual(["$ node --test", "Edit stats.js", "$ node --test"]);
    expect(session.todos.every((t) => t.status === "completed")).toBe(true);
    // Fry's own record agrees: the tests ran after the fix, and passed.
    expect(session.lastProof).toMatchObject({ verdict: "checked", files: [{ path: "stats.js", status: "modified" }] });
    const final = session.events().filter((e) => e.type !== "turn.ended" && e.type !== "turn.proof").at(-1);
    expect(final?.type === "assistant.message" && final.stopReason).toBe("stop");
  }, 30_000);
});
