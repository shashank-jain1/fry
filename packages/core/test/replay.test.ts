import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, exportTrajectory, normaliseResult, replayTrajectory, Session } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

/** Record a short session in a folder, and keep a copy of its starting files. */
async function record() {
  const cwd = mkdtempSync(join(tmpdir(), "fry-rec-"));
  writeFileSync(join(cwd, "notes.txt"), "alpha\nbeta\n");
  const start = mkdtempSync(join(tmpdir(), "fry-start-"));
  cpSync(cwd, start, { recursive: true });
  const log = new EventLog(":memory:");
  const provider = new ScriptedProvider().queue(
    { calls: [{ name: "read", args: { path: join(cwd, "notes.txt") } }] },
    { calls: [{ name: "edit", args: { path: "notes.txt", old_string: "beta", new_string: "gamma" } }, { name: "bash", args: { command: "cat notes.txt && echo done" } }] },
    { text: "Changed beta to gamma." },
    { calls: [{ name: "bash", args: { command: "wc -l notes.txt" } }] },
    { text: "Two lines." },
  );
  const session = Session.create({ log, provider, model: TEST_MODEL, cwd, version: "test", snapshot: () => ({}), instructions: false, jobPollMs: 0, spillRoot: join(cwd, ".spill"), mode: "full" });
  await session.prompt("change beta to gamma");
  await session.prompt("how many lines?");
  session.close();
  const row = log.findSession(session.id)!;
  return { cwd, start, trajectory: exportTrajectory(row, log.events(session.id)) };
}

const fresh = (from: string) => {
  const dir = mkdtempSync(join(tmpdir(), "fry-replay-"));
  cpSync(from, dir, { recursive: true });
  return dir;
};

describe("trajectory export", () => {
  it("pairs each reply with its tool results and the user message it answers", async () => {
    const { trajectory } = await record();
    expect(trajectory.schema).toBe("fry.trajectory/1");
    expect(trajectory.steps.map((s) => [s.index, s.user ?? null, s.assistant.toolCalls.map((c) => c.name)])).toEqual([
      [1, "change beta to gamma", ["read"]],
      [2, null, ["edit", "bash"]],
      [3, null, []],
      [4, "how many lines?", ["bash"]],
      [5, null, []],
    ]);
    expect(trajectory.steps[1]!.toolResults[1]!.content).toContain("gamma");
    expect(trajectory.totals).toMatchObject({ steps: 5, toolCalls: 4 });
  });
});

describe("replay", () => {
  it("reports the same results for an unchanged start, with the folder path rewritten", async () => {
    const { start, trajectory } = await record();
    const report = await replayTrajectory(trajectory, { dir: fresh(start), mode: "full", sandbox: { enabled: false }, snapshot: () => ({}) });
    expect(report).toMatchObject({ steps: 5, played: 5, compared: 4, same: 4, differences: [] });
    expect(report.diverged).toBeUndefined();
  });

  it("reports a tool result that changed", async () => {
    const { start, trajectory } = await record();
    const dir = fresh(start);
    writeFileSync(join(dir, "notes.txt"), "alpha\nbeta\nextra\n");
    const report = await replayTrajectory(trajectory, { dir, mode: "full", sandbox: { enabled: false }, snapshot: () => ({}) });
    expect(report.differences.length).toBeGreaterThan(0);
    expect(report.differences[0]).toMatchObject({ step: 1, name: "read" });
    expect(report.differences[0]!.firstDiff).toMatch(/^line \d+: recorded/);
  });

  it("says where a session ran past its recorded steps", async () => {
    const { start, trajectory } = await record();
    const cut = { ...trajectory, steps: trajectory.steps.slice(0, 2) };
    const report = await replayTrajectory(cut, { dir: fresh(start), mode: "full", sandbox: { enabled: false }, snapshot: () => ({}) });
    expect(report.diverged).toMatch(/^diverged at step 3/);
  });

  it("normalises what changes between runs", () => {
    expect(normaliseResult("ran /tmp/x/a.txt in 1.2s at 2026-12-16T10:00:00Z, job_ab12", "/tmp/x", "/home/me/p")).toBe("ran /home/me/p/a.txt in <duration> at <time>, job_<id>");
  });
});
