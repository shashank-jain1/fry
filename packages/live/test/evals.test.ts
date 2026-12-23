import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The checks of the Mac and Windows tasks (Phase 15 §2): nothing done is no pass, the right thing is.
interface Task {
  id: string;
  before?(dir: string): void;
  prompt(dir: string): string;
  check(r: { dir: string; reply: string; looked: boolean; did: unknown[]; out: string }): boolean;
}
const { MAC, WINDOWS } = (await import(new URL("../evals/tasks-computer.mjs", import.meta.url).href)) as { MAC: Task[]; WINDOWS: Task[] };

const change = (file: string, f: (t: string) => string) => writeFileSync(file, f(readFileSync(file, "utf8")));
const RIGHT: Record<string, (dir: string) => string | void> = {
  "save-as": (d) => writeFileSync(join(d, "empty.txt"), "Milk, eggs and bread\r\n"),
  "edit-file": (d) => change(join(d, "plan.txt"), (t) => t.replace("Monday", "Tuesday")),
  "replace-all": (d) => change(join(d, "door.txt"), (t) => t.replaceAll("olour", "olor")),
  "read-screen": () => "It costs 520 altogether.",
  calculator: () => "It shows 69,104.",
  "new-folder": (d) => void mkdirSync(join(d, "papers", "Archive")),
  rename: (d) => renameSync(join(d, "papers", "scan2.txt"), join(d, "papers", "contract.txt")),
  settings: () => `Build ${release().split(".").at(-1)}`,
};

describe.each([["a Mac", MAC], ["Windows", WINDOWS]] as const)("tasks for %s", (_name, tasks) => {
  it("are eight", () => expect(tasks.map((t) => t.id)).toEqual(Object.keys(RIGHT)));
  // `sw_vers` is on a Mac only.
  it.each(tasks.filter((t) => t.id !== "settings" || tasks === WINDOWS).map((t) => [t.id, t] as const))("%s", (id, task) => {
    const dir = mkdtempSync(join(tmpdir(), "fry-task-"));
    try {
      task.before?.(dir);
      const r = { dir, reply: "", looked: true, did: [], out: "" };
      expect(task.prompt(dir).length).toBeGreaterThan(20);
      expect(task.check(r)).toBe(false);
      const reply = RIGHT[id]!(dir) ?? "Done.";
      expect(task.check({ ...r, reply })).toBe(true);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
