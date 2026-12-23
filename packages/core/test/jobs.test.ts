import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, Redactor, Session } from "../src/index.js";
import { bashTool } from "../src/tools/bash.js";
import { fitOutput } from "../src/tools/condense.js";
import { jobTool } from "../src/tools/job.js";
import { createToolState } from "../src/tools/registry.js";
import { Spill } from "../src/tools/spill.js";
import type { ToolSessionState } from "../src/tools/types.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const temp = () => mkdtempSync(join(tmpdir(), "fry-jobs-"));
const states: ToolSessionState[] = [];
afterEach(() => {
  for (const s of states.splice(0)) for (const j of s.jobs.values()) j.kill();
});

function setup() {
  const state = createToolState(temp(), join(temp(), "spill"));
  states.push(state);
  let n = 0;
  const signal = new AbortController().signal;
  const start = (command: string) => bashTool.execute({ command, background: true }, { state, callId: `b${++n}`, signal, progress: () => {} });
  const job = (args: Parameters<typeof jobTool.execute>[0], callId = `j${++n}`) => jobTool.execute(args, { state, callId, signal, progress: () => {} });
  return { state, start, job };
}

describe("background jobs", () => {
  it("waits for a text, reads only what is new, and stops the job", async () => {
    const { state, start, job } = setup();
    await start("echo starting; sleep 0.4; echo Listening on 3000; sleep 0.4; echo request; sleep 60");
    const ready = await job({ action: "wait", text: "Listening on" });
    expect(ready.content).toMatch(/^"Listening on" is in the output of job1, which is still running\.\n\nstarting\nListening on 3000$/);
    expect(ready.isError).toBe(false);
    const more = await job({ action: "wait", text: "request", timeout: 10 });
    expect(more.content).toMatch(/\n\nrequest$/);
    expect((await job({ action: "read" })).content).toBe("job1: running.\n\n(no new output)");
    expect((await job({ action: "list" })).content).toMatch(/^job1 {2}running {2}echo starting/);
    expect((await job({ action: "stop" })).content).toMatch(/^job1 is stopped\./);
    expect(state.jobs.get("job1")!.exitCode).not.toBeUndefined();
  }, 30_000);

  it("says when the job ended first, or time was up", async () => {
    const { start, job } = setup();
    await start("echo 'port in use' >&2; exit 3");
    const ended = await job({ action: "wait", id: "job1", text: "Listening" });
    expect(ended.content).toBe('job1 ended (exit code 3) without "Listening".\n\nport in use');
    expect(ended.isError).toBe(true);
    await start("sleep 60");
    const late = await job({ action: "wait", id: "job2", text: "never", timeout: 1 });
    expect(late.content).toMatch(/^job2 is still running after 1 s and "never" has not appeared\./);
    await expect(job({ action: "read" })).resolves.toMatchObject({ details: { jobId: "job2" } });
    await expect(job({ action: "read", id: "job9" })).rejects.toThrow("There is no job job9. Jobs: job1, job2.");
  }, 30_000);

  it("ends a wait, not the job, when the user wants an answer", async () => {
    const { state, start, job } = setup();
    await start("sleep 60");
    const waiting = job({ action: "wait", text: "never", timeout: 60 }, "w");
    await new Promise((r) => setTimeout(r, 150));
    state.detachable.get("w")!();
    expect((await waiting).content).toMatch(/^Stopped waiting for job1; it is still running\./);
    expect(state.jobs.get("job1")!.exitCode).toBeUndefined();
  }, 30_000);

  it("works in the same step as the start, and does not wake the model for what it already saw", async () => {
    const provider = new ScriptedProvider();
    const cwd = temp();
    const session = Session.create({ log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", mode: "full", instructions: false, jobPollMs: 50, snapshot: () => ({ cwd }), spillRoot: join(temp(), "spill"), redactor: new Redactor({}) });
    provider.queue({ calls: [{ name: "bash", args: { command: "sleep 0.2; echo built", background: true } }, { name: "job", args: { action: "wait" } }] }, { text: "Built." }, { text: "never asked" });
    await session.prompt("build it");
    const result = session.events().findLast((e) => e.type === "tool.result");
    expect(result?.type === "tool.result" && result.content).toMatch(/^job1 ended \(exit code 0\)\.\n\nbuilt/);
    await new Promise((r) => setTimeout(r, 300));
    expect(session.events().some((e) => e.type === "job.finished")).toBe(true);
    expect(provider.requests).toHaveLength(2);
    session.close();
  }, 30_000);
});

describe("cutting long output", () => {
  const spill = () => new Spill(temp());
  const passing = (from: number, n: number) => Array.from({ length: n }, (_, i) => `✔ case ${from + i} does what it should (1.${i % 10}ms)`).join("\n");

  it("keeps the failures in the middle, which head and tail alone would hide", () => {
    const failure = "✖ adds tax before the discount (3ms)\n  AssertionError [ERR_ASSERTION]: 118 !== 119\n      at cart.test.js:41:10";
    const text = `> npm test\n${passing(0, 900)}\n${failure}\n${passing(900, 900)}\nℹ pass 1800\nℹ fail 1`;
    const out = fitOutput(spill(), text, 30_000, "t");
    expect(out.cut).toBe(true);
    expect(out.text).toContain("118 !== 119\n      at cart.test.js:41:10");
    expect(out.text).toContain("ℹ fail 1");
    expect(out.text).toMatch(/^> npm test/);
    expect(out.text).toContain(`Full output: ${out.path}`);
    expect(out.text.length).toBeLessThan(30_500);
    // What it did before, for comparison: the failure is lost.
    expect(spill().fit(text, 30_000, "t").text).not.toContain("118 !== 119");
  });

  it("knows compilers and other languages, and is not fooled by 0 errors or by names of passing tests", () => {
    const pad = passing(0, 1500);
    for (const line of ["src/cart.ts(41,7): error TS2322: Type 'string' is not assignable to type 'number'.", "error[E0382]: borrow of moved value: `x`", "E       assert 118 == 119", "FAILED tests/test_cart.py::test_tax", "thread 'main' panicked at src/lib.rs:4:5", "npm ERR! code ELIFECYCLE"]) {
      expect(fitOutput(spill(), `${pad}\n${line}\n${pad}`, 20_000, "t").text, line).toContain(line);
    }
    const calm = `${pad}\nfound 0 errors\n✔ shows TypeError: for a bad price\n${pad}`;
    expect(fitOutput(spill(), calm, 20_000, "t").text).not.toContain("about failures");
  });

  it("leaves short output alone, and copes with thousands of errors and one endless line", () => {
    expect(fitOutput(spill(), "Error: x", 100, "t")).toEqual({ text: "Error: x", cut: false });
    const many = Array.from({ length: 5000 }, (_, i) => `src/a.ts:${i}:1: error TS1005: ';' expected.`).join("\n");
    const out = fitOutput(spill(), many, 30_000, "t").text;
    expect(out.length).toBeLessThan(31_000);
    expect(out).toContain("the first ones");
    expect(fitOutput(spill(), `Error: ${"x".repeat(200_000)}`, 30_000, "t").text.length).toBeLessThan(31_000);
  });
});

describe("kinds of failure", () => {
  it("are kept in the log, and a refusal says not to look for a way round", async () => {
    const provider = new ScriptedProvider();
    const cwd = temp();
    writeFileSync(join(cwd, "a.txt"), "x\n");
    const session = Session.create({ log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", mode: "full", rules: { deny: ["bash(git push*)"] }, instructions: false, snapshot: () => ({ cwd }), spillRoot: join(temp(), "spill"), redactor: new Redactor({}) });
    provider.queue({ calls: [{ name: "bash", args: {} }, { name: "edit", args: { path: "a.txt", old_string: "x", new_string: "y" } }, { name: "bash", args: { command: "git push" } }] }, { text: "Done." });
    await session.prompt("go");
    const results = session.events().flatMap((e) => (e.type === "tool.result" ? [e] : []));
    expect(results.map((r) => r.details?.failure)).toEqual(["fix-arguments", "changed", "refused"]);
    expect(results[2]!.content).toContain("Do not look for another way");
  });
});
