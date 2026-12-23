import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { lastNight, nightAnswer, nightCommand, type NightCommand, tasksIn } from "../src/night.js";

// Night shift (Phase 16 §2): each task in its own copy, a limit on the money, nothing brought in without a yes.

let root: string;
let repo: string;
let data: string;
let log: EventLog;
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fry-night-"));
  repo = join(root, "repo");
  data = join(root, "data");
  log = new EventLog(":memory:");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "first");
  // Not committed: the copies have it, too.
  writeFileSync(join(repo, "mine.txt"), "mine\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

type Turn = Parameters<ScriptedProvider["queue"]>[number];
const write = (path: string, content: string): Turn => ({ calls: [{ name: "write", args: { path, content } }] });

class Paid extends ScriptedProvider {
  cost = 0;
  override async *stream(...a: Parameters<ScriptedProvider["stream"]>) {
    for await (const e of super.stream(...a)) yield e.type === "done" ? { ...e, result: { ...e.result, usage: { ...e.result.usage, cost: this.cost } } } : e;
  }
}

const read = (path: string): Turn => ({ calls: [{ name: "read", args: { path } }] });

/** Each task takes the next script. */
function setup(scripts: Turn[][], options: NightCommand["options"] = { budget: "4" }, cost = 0) {
  const printed: string[] = [];
  const asked: { cwd: string; trustAs?: string | undefined; usd?: number | undefined; resumeId?: string | undefined }[] = [];
  const stop = new AbortController();
  const ctx: NightCommand = {
    dataDir: data,
    cwd: repo,
    print: (l) => void printed.push(l),
    options,
    signal: stop.signal,
    host: () => ({
      open: async (r) => {
        asked.push({ cwd: r.cwd, trustAs: r.trustAs, usd: r.budget?.usd, resumeId: r.resumeId });
        const provider = new Paid();
        provider.cost = cost;
        provider.queue(...(scripts.shift() ?? [{ text: "nothing to do" }]));
        const o = { log, provider, model: TEST_MODEL, cwd: r.cwd, version: "t", mode: r.mode!, ...(r.budget ? { budget: r.budget } : {}) };
        const session = r.resumeId ? Session.resume(r.resumeId, o) : Session.create(o);
        return { session, cwd: r.cwd, dispose: async () => session.close() } as never;
      },
    }),
  };
  return { ctx, printed, asked, stop, run: (...args: string[]) => nightCommand(args, ctx) };
}

describe("night shift", () => {
  it("reads a list", () => {
    expect(tasksIn("# Tonight\n\n- [ ] Fix the login\n  It fails on Safari.\n- [x] Done already\n* Add a test\n\nNotes that are no task\n2. Third\n")).toEqual(["Fix the login\nIt fails on Safari.", "Add a test", "Third"]);
  });

  it("works through the list in copies, and brings in only what gets a yes", async () => {
    writeFileSync(join(repo, "tasks.md"), "- Make b\n- Change a\n- Look around\n- Make c\n");
    const { run, printed, asked } = setup(
      [
        [write("b.txt", "b\n"), { text: "Made b." }],
        [read("a.txt"), write("a.txt", "ONE\ntwo\nthree\n"), { text: "Changed a." }],
        [{ text: "Nothing to change." }],
        [write("c.txt", "c\n"), { text: "Made c." }],
      ],
      { budget: "4", check: ["test ! -e c.txt"] },
    );
    expect(await run("tasks.md")).toBe(0);
    // Copies, with what was not committed; the folder itself is as it was.
    expect(asked.every((a) => a.cwd !== repo && a.trustAs === repo)).toBe(true);
    expect(asked[0]!.usd).toBeCloseTo(1);
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
    const report = printed.at(-1)!;
    expect(report).toContain("✓ 1. Make b\n   ready · 1 file +1 −0 · test ! -e c.txt passed");
    expect(report).toContain("– 3. Look around\n   changed nothing");
    expect(report).toContain("✗ 4. Make c\n   failed");
    expect(report).toContain("fails with its work, and did not before");
    expect(git("branch", "--list", "fry/*").split("\n")).toHaveLength(3);

    const shown = await nightAnswer(data, "show 1", repo);
    expect(shown).toContain("It says:\nMade b.");
    expect(shown).toContain("+b");
    // The user went on in the same file, elsewhere: both are kept.
    writeFileSync(join(repo, "a.txt"), "one\ntwo\nthree\nfour\n");
    expect(await nightAnswer(data, "yes 1 2", repo)).toContain("1: in your folder, not committed: b.txt.");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ONE\ntwo\nthree\nfour\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b\n");
    expect(await nightAnswer(data, "yes 1", repo)).toContain("in your folder already");
    expect(await nightAnswer(data, "no all", repo)).toBe("4: thrown away.");
    expect(await nightAnswer(data, "yes 3", repo)).toContain("no work to decide on");
    expect(git("branch", "--list", "fry/*")).toBe("");
    expect(git("log", "--oneline").split("\n")).toHaveLength(1);
  });

  it("keeps work out that does not fit any more", async () => {
    const { run } = setup([[read("a.txt"), write("a.txt", "ONE\ntwo\nthree\n"), { text: "ok" }]]);
    await run("Change a");
    writeFileSync(join(repo, "a.txt"), "1\ntwo\nthree\n");
    expect(await nightAnswer(data, "yes 1", repo)).toContain("changed the same places since: a.txt. Nothing was written");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("1\ntwo\nthree\n");
    // Going on gives the model both versions; what it makes of them fits.
    const again = setup([[read("a.txt"), write("a.txt", "1, ONE\ntwo\nthree\n"), { text: "Fitted." }]]);
    await again.run("go");
    const sent = again.asked[0]!;
    expect(sent.resumeId).toBeDefined();
    expect(JSON.stringify(log.events(sent.resumeId!))).toContain("Both versions of the same places are in a.txt");
    expect(lastNight(data, repo)!.tasks[0]).toMatchObject({ status: "done", changes: [{ path: "a.txt", added: 1, removed: 1 }] });
    expect(await nightAnswer(data, "yes 1", repo)).toContain("in your folder");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("1, ONE\ntwo\nthree\n");
  });

  it("refuses what nobody can allow, and stops when told, to go on another time", async () => {
    const first = setup([[{ calls: [{ name: "bash", args: { command: "npm publish" } }] }, write("d.txt", "half\n"), { text: "I could not publish." }]], { budget: "2", mode: "auto-edit" });
    await first.run("Publish it");
    expect(lastNight(data, repo)!.tasks[0]).toMatchObject({ refused: 1, status: "done" });

    const second = setup([[write("e.txt", "half\n"), { text: "x" }]]);
    const open = second.ctx.host();
    second.ctx.host = () => ({
      open: async (r) => {
        const o = await open.open(r);
        o.session.subscribe((e) => void (e.type === "tool.result" && second.stop.abort()));
        return o;
      },
    });
    await second.run("Make e", "Make f");
    const night = lastNight(data, repo)!;
    expect(night.tasks.map((t) => t.status)).toEqual(["partly", "waiting"]);
    expect(night.tasks[1]!.why).toContain("you stopped the night");
    const third = setup([[read("e.txt"), write("e.txt", "whole\n"), { text: "Finished." }], [{ text: "Nothing needed." }]]);
    await third.run("go");
    expect(third.asked[0]!.resumeId).toBe(night.tasks[0]!.sessionId);
    expect(lastNight(data, repo)!.tasks.map((t) => t.status)).toEqual(["done", "nothing"]);
    await nightAnswer(data, "yes 1", repo);
    expect(readFileSync(join(repo, "e.txt"), "utf8")).toBe("whole\n");
  });

  it("begins nothing once the money is gone, and asks for a limit first", async () => {
    // Half each; the first costs more than its share with one reply, and is stopped before the next one.
    const { run, printed } = setup([[write("x.txt", "x\n"), { text: "never said" }]], { budget: "1" }, 1);
    await run("One", "Two");
    expect(lastNight(data, repo)!.tasks).toMatchObject([
      { status: "partly", cost: 1, why: "Its share of the money was spent." },
      { status: "waiting", cost: 0, why: "Not begun: the money was spent." },
    ]);
    expect(printed.at(-1)).toContain("$1.00 of $1.00");
    const none = setup([], {});
    expect(await none.run("One")).toBe(2);
    expect(none.printed.at(-1)).toContain("--budget 5");
    const plan = setup([], { budget: "1", mode: "plan" });
    expect(await plan.run("One")).toBe(2);
  });
});
