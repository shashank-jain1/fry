import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobStore } from "@fry/core";
import { type Routine, Routines } from "@fry/live";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeApp, FakeHelper } from "../../live/test/fake-helper.js";
import { cronCommand } from "../src/cron-command.js";
import { routineProblem, routineRunner } from "../src/routine-run.js";

// Phase 15 §7: routines with nobody at the keyboard.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const WEEKLY: Routine = { name: "weekly", say: [], needs: ["to"], steps: [{ app: "mail", do: "set", find: { role: "text", name: "To" }, text: "{to}" }, { app: "mail", do: "click", find: { role: "push button", name: "Send" } }] };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "fry-rr-"));
  dirs.push(dir);
  const routines = new Routines(join(dir, "routines"), join(dir, "ok.json"));
  routines.save(WEEKLY);
  const sent: string[] = [];
  const app: FakeApp = { name: "mail", title: "Mail", active: true, controls: [{ role: "text", name: "To", editable: true, text: "" }, { role: "push button", name: "Send", onPress: (a) => void sent.push(a.controls[0]!.text!) }] };
  const helper = new FakeHelper([app]);
  return { dir, routines, sent, helper, runner: (waitMs = 5) => routineRunner({ dataDir: dir, routines, helper, waitMs, tries: 3, config: { previewMs: 0 } }) };
}

describe("a routine with nobody at the keyboard", () => {
  it("starts live control for itself, asks before the risky step, and ends it", async () => {
    const { runner, sent } = setup();
    const asked: string[] = [];
    const yes = await runner()({ name: "weekly", values: { to: "Mia" }, ask: async (why) => (asked.push(why), true) });
    expect(yes).toMatchObject({ ok: true });
    expect(sent).toEqual(["Mia"]);
    expect(asked.some((a) => a.includes("it sends or publishes something"))).toBe(true);
    const no = await runner()({ name: "weekly", values: { to: "Mia" }, ask: async (why) => !why.includes("sends") });
    expect([no.ok, sent.length]).toEqual([false, 1]);
  });

  it("does nothing that is new, was changed, or lacks what it needs", async () => {
    const { routines, runner } = setup();
    expect(routineProblem(routines, "weekly", { to: "Mia" })).toBeUndefined();
    expect(routineProblem(routines, "weekly", {})).toContain("needs to=…");
    expect(routineProblem(routines, "weekly", { to: "Mia", cc: "Bo" })).toContain('no "cc"');
    expect(routineProblem(routines, "monthly", {})).toContain('no routine "monthly"');
    expect((await runner()({ name: "weekly", values: {}, ask: async () => true })).text).toContain("needs to=…");
  });

  it("goes on a schedule only when it can run there", async () => {
    const { dir, routines } = setup();
    const jobs = new JobStore(dir);
    const out: string[] = [];
    const add = (values: string[], routine = "weekly") => cronCommand(["add", "every friday at 5pm"], { routine, input: values }, { jobs, cwd: dir, print: (l) => void out.push(l), gatewayRunning: true, routineProblem: (n, v) => routineProblem(routines, n, v) });
    expect(await add([])).toBe(1);
    expect(jobs.list()).toHaveLength(0);
    expect(await add(["to=Mia"])).toBe(0);
    expect(jobs.list()[0]).toMatchObject({ name: "routine weekly", routine: { name: "weekly", values: { to: "Mia" } } });
  });
});
