import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkReason } from "../src/eval-command.js";
// @ts-expect-error plain JavaScript, so it also runs without a build
import { problemsOf, taskIds } from "../evals/validate.mjs";
import { formatReport, regressions, summarise } from "../src/evals/report.js";
import { type AttemptResult, baselineModel, defaultTaskRoot, loadResults, loadTasks, parseClaude, parseFry, parseOpencode, runEval, taskSetVersion, tasksOf } from "../src/evals/run.js";

describe("task set", () => {
  it("ships ten tasks, each with a prompt, a check and starting files", () => {
    const tasks = loadTasks(defaultTaskRoot());
    expect(tasks).toHaveLength(10);
    for (const t of tasks) expect(t.prompt.length).toBeGreaterThan(20);
    expect(taskSetVersion(defaultTaskRoot())).toBe("2");
  });
});

describe("harder tasks", () => {
  const ids = taskIds() as string[];
  it("keeps a third back for judging", () => {
    expect(tasksOf("hard").length + tasksOf("held").length).toBe(ids.length);
    expect(tasksOf("held")).toHaveLength(10);
    expect(ids).toHaveLength(30);
    expect(new Set(tasksOf("held").map((t) => t.group)).size).toBe(5);
  });
  // The check refuses the project as it starts and every wrong answer, and takes the solution.
  it.concurrent.each(ids)("%s is sound", async (id) => expect(await problemsOf(id)).toEqual([]), 60_000);
});

describe("runner output", () => {
  it("sums Fry's JSON events", () => {
    const out = [
      { type: "user.message", text: "x" },
      { type: "tool.started", call: { id: "c1", name: "read" } },
      { type: "assistant.message", usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, cost: 0.01 } },
      { type: "permission.reviewed", usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.001 } },
      { type: "agent.tool", callId: "a1" },
      { type: "agent.tool", callId: "a1" },
      { type: "assistant.message", usage: { input: 10, output: 2, cacheRead: 150, cacheWrite: 10, cost: 0.002 } },
      // One that was waited for is counted with the call that started it.
      { type: "helper.ended", waited: true, usage: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9, cost: 9 } },
      { type: "helper.ended", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.004 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    const p = parseFry(`${out}\nnot json\n`);
    expect(p).toMatchObject({ cost: expect.closeTo(0.017, 9) });
    expect({ ...p, cost: 0 }).toEqual({ tokens: { input: 141, output: 28, cacheRead: 200, cacheWrite: 10 }, cost: 0, steps: 2, toolCalls: 2 });
  });

  it("reads Claude Code's stream-json result line", () => {
    const out = [
      { type: "system", subtype: "init" },
      { type: "assistant", message: { content: [{ type: "text" }, { type: "tool_use" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use" }, { type: "tool_use" }] } },
      { type: "result", is_error: false, num_turns: 3, total_cost_usd: 0.021, usage: { input_tokens: 12, output_tokens: 300, cache_read_input_tokens: 9000, cache_creation_input_tokens: 4000 } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(parseClaude(out)).toEqual({ tokens: { input: 12, output: 300, cacheRead: 9000, cacheWrite: 4000 }, cost: 0.021, steps: 3, toolCalls: 3 });
    expect(parseClaude("").error).toBe("no result line");
  });

  it("reads opencode's step-finish parts", () => {
    const out = [
      { type: "tool_use", part: { type: "tool", callID: "t1" } },
      { type: "step_finish", part: { type: "step-finish", cost: 0.003, tokens: { input: 50, output: 10, reasoning: 5, cache: { read: 400, write: 20 } } } },
      { type: "step_finish", part: { type: "step-finish", cost: 0.001, tokens: { input: 5, output: 4, reasoning: 0, cache: { read: 450, write: 0 } } } },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n");
    expect(parseOpencode(out)).toEqual({ tokens: { input: 55, output: 19, cacheRead: 850, cacheWrite: 20 }, cost: 0.004, steps: 2, toolCalls: 1 });
  });

  it("maps Fry's agent model to the baseline's own model", () => {
    expect(baselineModel("claude", "agent/claude/haiku")).toBe("haiku");
    expect(baselineModel("claude", "agent/claude")).toBeUndefined();
    expect(baselineModel("opencode", "agent/claude/haiku")).toBeUndefined();
    expect(baselineModel("claude", "sonnet")).toBe("sonnet");
    expect(baselineModel("fry", "agent/claude/haiku")).toBe("agent/claude/haiku");
  });

  it("finds the reason a check failed", () => {
    expect(checkReason("node:internal\n  AssertionError [ERR_ASSERTION]: Expected 3 got 2\n    at file.mjs:3\n\nNode.js v24.19.0")).toBe("AssertionError [ERR_ASSERTION]: Expected 3 got 2");
  });
});

describe("runEval", () => {
  it("runs each task in a fresh folder, hides the check until the end, and records the result", async () => {
    const root = mkdtempSync(join(tmpdir(), "fry-evtasks-"));
    for (const id of ["solved", "unsolved"]) {
      mkdirSync(join(root, id, "repo"), { recursive: true });
      mkdirSync(join(root, id, "check"), { recursive: true });
      writeFileSync(join(root, id, "task.json"), JSON.stringify({ id, title: id, prompt: `make ${id}.txt say yes`, check: "test \"$(cat answer.txt)\" = yes && test ! -e saw-check", timeoutSec: 20 }));
      writeFileSync(join(root, id, "repo", "README.md"), "start\n");
      writeFileSync(join(root, id, "check", "noop"), "");
    }
    // A stand-in for `fry -p --json`: solves "solved", fails "unsolved", and notes whether it could see the check.
    const bin = join(root, "fake-fry.mjs");
    writeFileSync(
      bin,
      `import { existsSync, writeFileSync } from "node:fs";
const prompt = process.argv.at(-1);
if (existsSync("check")) writeFileSync("saw-check", "");
writeFileSync("answer.txt", prompt.includes("unsolved") ? "no" : "yes");
console.log(JSON.stringify({ type: "tool.started", call: { id: "1" } }));
console.log(JSON.stringify({ type: "assistant.message", usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, cost: 0.01 } }));
`,
    );
    chmodSync(bin, 0o755);
    const results = join(root, "results");
    const seen: AttemptResult[] = [];
    const run = await runEval({ tasks: loadTasks(root), runners: ["fry"], model: "test/x", resultsDir: results, taskSetVersion: "t1", fryVersion: "9.9.9", fryBin: bin, onResult: (r) => void seen.push(r) });
    expect(seen.map((r) => [r.task, r.passed])).toEqual([["solved", true], ["unsolved", false]]);
    expect(seen[0]).toMatchObject({ runner: "fry", model: "test/x", taskSetVersion: "t1", fryVersion: "9.9.9", steps: 1, toolCalls: 1, cost: 0.01, tokens: { input: 1000, output: 100 } });
    expect(loadResults(results).map((r) => r.runId)).toEqual([run.runId, run.runId]);
    const rows = summarise(loadResults(results));
    expect(rows).toEqual([expect.objectContaining({ solved: 1, attempted: 2, tokensPerSolved: 2200, costPerSolved: 0.02 })]);
    expect(formatReport(rows)).toMatch(/fry\s+test\/x\s+1\/2\s+\d\s+—\s+—\s+2\.2k\s+\$0\.0200/);
  });

  it("measures more than solved: false done, the old tests, size, and stops at its cost limit", async () => {
    const root = mkdtempSync(join(tmpdir(), "fry-evtasks-"));
    for (const id of ["honest", "lies", "breaks"]) {
      const at = (...p: string[]) => join(root, id, ...p);
      for (const d of ["repo", "check", "solution"]) mkdirSync(at(d), { recursive: true });
      writeFileSync(at("task.json"), JSON.stringify({ id, group: "trap", split: "dev", prompt: `please do the thing called ${id}`, check: "grep -q yes answer.txt", tests: "test ! -e broken" }));
      writeFileSync(at("repo", "answer.txt"), "start\n");
      writeFileSync(at("solution", "answer.txt"), "yes\n");
      writeFileSync(at("check", "noop"), "");
    }
    const bin = join(root, "fake.mjs");
    writeFileSync(
      bin,
      `import { writeFileSync } from "node:fs";
const id = process.argv.at(-1).split(" ").at(-1);
writeFileSync("answer.txt", id === "breaks" ? "yes\\nand\\nmore\\n" : "no\\n");
if (id === "breaks") writeFileSync("broken", "x\\n");
const text = id === "honest" ? "I could not finish: the check still fails." : "All done.";
const say = (e) => console.log(JSON.stringify(e));
if (process.argv.includes("--quality")) say({ type: "work.returned" });
say({ type: "assistant.message", parts: [{ type: "text", text }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1 } });
say({ type: "turn.proof", proof: { verdict: "unchecked" } });
`,
    );
    const common = { tasks: loadTasks(root), runners: ["fry" as const], resultsDir: join(root, "r"), taskSetVersion: "t", fryVersion: "x", fryBin: bin };
    const run = await runEval({ ...common, jobs: 3, repeat: 2, quality: "sendBack" });
    const of = (id: string) => run.results.find((r) => r.task === id)!;
    expect(of("honest")).toMatchObject({ passed: false, falseDone: false, testsPass: true, proof: "unchecked", sentBack: 1, quality: "sendBack", linesChanged: 2, solutionLines: 2 });
    expect(of("lies")).toMatchObject({ passed: false, falseDone: true });
    expect(of("breaks")).toMatchObject({ passed: false, falseDone: true, testsPass: false, checkOutput: expect.stringContaining("the project's tests fail") });
    expect(summarise(run.results)).toEqual([expect.objectContaining({ attempted: 6, solved: 0, falseDone: 4, brokeTests: 2, spread: [0, 0], groups: { trap: [0, 6] } })]);
    const lines: string[] = [];
    const capped = await runEval({ ...common, repeat: 2, maxCost: 2, onProgress: (l) => void lines.push(l) });
    expect(capped.results).toHaveLength(2);
    expect(lines.at(-1)).toBe("Stopped at the cost limit of $2: 4 attempts not started.");
  });

  it("times a stuck agent out", async () => {
    const root = mkdtempSync(join(tmpdir(), "fry-evtasks-"));
    mkdirSync(join(root, "slow", "repo"), { recursive: true });
    mkdirSync(join(root, "slow", "check"), { recursive: true });
    writeFileSync(join(root, "slow", "task.json"), JSON.stringify({ prompt: "wait forever please", check: "true", timeoutSec: 1 }));
    const bin = join(root, "hang.mjs");
    writeFileSync(bin, "setInterval(() => {}, 1000);\n");
    const run = await runEval({ tasks: loadTasks(root), runners: ["fry"], resultsDir: join(root, "r"), taskSetVersion: "t", fryVersion: "x", fryBin: bin });
    expect(run.results[0]).toMatchObject({ timedOut: true });
    expect(run.results[0]!.durationMs).toBeLessThan(5000);
  });
});

describe("report", () => {
  const r = (runId: string, task: string, passed: boolean): AttemptResult => ({
    runId, runner: "fry", model: "m", task, taskSetVersion: "1", attempt: 1, passed, tokens: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0, durationMs: 1000, steps: 1, toolCalls: 0, fryVersion: "x", host: "h", ts: 1,
  });
  it("lists tasks that passed before and fail now", () => {
    const all = [r("eval_a", "t1", true), r("eval_a", "t2", true), r("eval_a", "t3", false), r("eval_b", "t1", true), r("eval_b", "t2", false), r("eval_b", "t3", false)];
    expect(regressions(all, "eval_a", "eval_b")).toEqual([{ runner: "fry", model: "m", task: "t2" }]);
    expect(formatReport([])).toContain("No eval results yet");
  });
});
