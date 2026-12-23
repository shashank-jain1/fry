import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Checkpoints, type EventLog, exportTrajectory, replayTrajectory, type Trajectory } from "@fry/core";
import { formatReport, regressions, summarise } from "./evals/report.js";
import { defaultTaskRoot, loadResults, RUNNERS, type RunnerName, runEval, TASK_SETS, type TaskSet, tasksOf, taskSetVersion } from "./evals/run.js";

function gitSnapshot(dir: string): void {
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=fry", "-c", "user.email=fry@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });
  try {
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "replay start", "--allow-empty");
  } catch {
    // Without git the replay still runs; git commands will just answer differently.
  }
}

/** Where `fry` keeps a folder's checkpoints: one store per workspace, keyed by a hash of its path. */
export function checkpointStoreDir(dataDir: string, cwd: string): string {
  return join(dataDir, "checkpoints", createHash("sha256").update(cwd).digest("hex").slice(0, 16));
}

export const EVAL_USAGE = `fry eval — run the task set, compare agents, replay sessions

  fry eval tasks                          List the tasks
  fry eval run [options]                  Run the tasks and record the results
      --set <name>         basic (default, ten short tasks), hard, held (kept back for judging), all
      --quality <list>     Fry's quality settings: sendBack,checks,stuck,review,format,commands,habits,profile, or all, none
      --jobs <n>           attempts at the same time (default 1)
      --max-cost <dollars> start nothing more once this much is spent
      --tasks a,b          only these tasks
      -m, --model <m>      the model (default: your default model)
      --runner <name>      fry (default), claude, opencode; repeat for several
      --repeat <n>         attempts per task
      --label <text>       a name for this run
      --mode <mode>        Fry's permission mode (default auto-edit: commands run in the sandbox)
      --exec docker        run Fry's commands in a container
      --keep               keep each task's folder
  fry eval report [--all] [--compare <runA> --compare <runB>] [--json]
  fry eval replay <session-id | trajectory.json> [--in <folder>] [--mode full]
      Re-run a session's recorded model replies with today's tools; differences exit 1.`;

export interface EvalContext {
  dataDir: string;
  log: EventLog;
  cwd: string;
  version: string;
  print: (line: string) => void;
  fail: (message: string) => number;
}

export interface EvalFlags {
  tasks?: string;
  model?: string;
  runner?: string[];
  repeat?: string;
  label?: string;
  mode?: string;
  exec?: string;
  keep?: boolean;
  set?: string;
  jobs?: string;
  maxCost?: string;
  quality?: string;
  all?: boolean;
  compare?: string[];
  json?: boolean;
  in?: string;
}

function gitSha(): string | undefined {
  try {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    return execFileSync("git", ["-C", root, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The line of a failed check that says why: an assertion or error message, not Node's version banner. */
export function checkReason(output: string): string {
  const lines = output.split("\n").map((l) => l.trim()).filter((l) => l && !/^Node\.js v\d/.test(l) && !/^at /.test(l));
  return (lines.find((l) => /assert|error|expected|fail|not |no /i.test(l)) ?? lines.at(-1) ?? "check failed").slice(0, 160);
}

export async function evalCommand(args: string[], flags: EvalFlags, ctx: EvalContext): Promise<number> {
  const [sub, ...rest] = args;
  const resultsDir = join(ctx.dataDir, "evals");
  const root = defaultTaskRoot();
  const set = (flags.set ?? (flags.tasks ? "all" : "basic")) as TaskSet;
  if (!TASK_SETS.includes(set)) return ctx.fail(`--set must be one of ${TASK_SETS.join(", ")}.`);
  switch (sub) {
    case "tasks": {
      const tasks = tasksOf(flags.set ? set : "all", root);
      for (const t of tasks) ctx.print(`${t.id.padEnd(24)} ${t.title}  [${[t.group, t.split === "held" ? "held" : "", ...t.tags].filter(Boolean).join(", ")}]`);
      ctx.print(`\n${tasks.length} tasks · task set version ${taskSetVersion(root)} · ${root}`);
      return 0;
    }
    case "run": {
      let tasks = tasksOf(set, root);
      if (flags.tasks) {
        const wanted = new Set(flags.tasks.split(",").map((s) => s.trim()));
        const unknown = [...wanted].filter((w) => !tasks.some((t) => t.id === w));
        if (unknown.length) return ctx.fail(`Unknown task${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. See \`fry eval tasks\`.`);
        tasks = tasks.filter((t) => wanted.has(t.id));
      }
      const runners = (flags.runner?.length ? flags.runner : ["fry"]) as RunnerName[];
      const bad = runners.filter((r) => !RUNNERS.includes(r));
      if (bad.length) return ctx.fail(`--runner must be one of ${RUNNERS.join(", ")}.`);
      const repeat = flags.repeat ? Number(flags.repeat) : 1;
      if (!Number.isInteger(repeat) || repeat < 1) return ctx.fail("--repeat must be a whole number of at least 1.");
      const jobs = flags.jobs ? Number(flags.jobs) : 1;
      if (!Number.isInteger(jobs) || jobs < 1) return ctx.fail("--jobs must be a whole number of at least 1.");
      const maxCost = flags.maxCost ? Number(flags.maxCost) : undefined;
      if (maxCost !== undefined && !(maxCost > 0)) return ctx.fail("--max-cost must be a number of dollars.");
      ctx.print(`Running ${tasks.length} task${tasks.length === 1 ? "" : "s"} with ${runners.join(", ")}${flags.model ? ` on ${flags.model}` : ""}.`);
      const sha = gitSha();
      const { runId, results, file } = await runEval({
        tasks,
        runners,
        ...(flags.model ? { model: flags.model } : {}),
        repeat,
        jobs,
        ...(maxCost !== undefined ? { maxCost } : {}),
        ...(flags.quality ? { quality: flags.quality } : {}),
        ...(flags.label ? { label: flags.label } : {}),
        mode: flags.mode ?? "auto-edit",
        ...(flags.exec ? { exec: flags.exec } : {}),
        keep: flags.keep ?? false,
        resultsDir,
        taskSetVersion: taskSetVersion(root),
        fryVersion: ctx.version,
        fryBin: fileURLToPath(new URL("./main.js", import.meta.url)),
        ...(sha ? { gitSha: sha } : {}),
        onProgress: (l) => ctx.print(l),
        onResult: (r) => {
          const tokens = r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite;
          const why = r.passed ? "" : r.timedOut ? " (timed out)" : r.error ? ` (${r.error})` : r.checkOutput ? ` (${checkReason(r.checkOutput)})` : "";
          ctx.print(`  ${r.passed ? "✓" : "✗"} ${Math.round(r.durationMs / 1000)}s · ${tokens} tokens · $${r.cost.toFixed(4)} · ${r.steps} steps · ${r.toolCalls} tools${r.falseDone ? " · said done" : ""}${why}`);
        },
      });
      ctx.print(`\n${formatReport(summarise(results))}\n\nRun ${runId} saved to ${file}.`);
      return 0;
    }
    case "report": {
      const all = loadResults(resultsDir);
      if (flags.compare?.length) {
        if (flags.compare.length !== 2) return ctx.fail("Give --compare twice: the earlier run, then the later one.");
        const [a, b] = flags.compare.map((id) => (id.startsWith("eval_") ? id : `eval_${id}`)) as [string, string];
        const lost = regressions(all, a, b);
        if (flags.json) ctx.print(JSON.stringify(lost, null, 2));
        else ctx.print(lost.length ? `Passed in ${a}, failed in ${b}:\n${lost.map((l) => `  ${l.task} · ${l.runner} · ${l.model}`).join("\n")}` : `No regressions from ${a} to ${b}.`);
        return lost.length ? 1 : 0;
      }
      const rows = summarise(all).sort((x, y) => x.ts - y.ts);
      const runIds = [...new Set(rows.map((r) => r.runId))];
      const shown = flags.all ? rows : rows.filter((r) => runIds.slice(-5).includes(r.runId));
      ctx.print(flags.json ? JSON.stringify(shown, null, 2) : formatReport(shown));
      return 0;
    }
    case "replay": {
      const target = rest[0];
      if (!target) return ctx.fail("Usage: fry eval replay <session-id | trajectory.json> [--in <folder>]");
      let trajectory: Trajectory;
      if (existsSync(target)) {
        trajectory = JSON.parse(readFileSync(target, "utf8")) as Trajectory;
        if (trajectory.schema !== "fry.trajectory/1") return ctx.fail(`${target} is not a fry.trajectory/1 file.`);
      } else {
        const row = ctx.log.findSession(target);
        if (!row) return ctx.fail(`No session ${target}.`);
        trajectory = exportTrajectory(row, ctx.log.events(row.id));
      }
      if (trajectory.steps.length === 0) return ctx.fail("That session has no model replies to replay.");
      const dir = mkdtempSync(join(tmpdir(), "fry-replay-"));
      try {
        if (flags.in) {
          cpSync(flags.in, dir, { recursive: true });
          ctx.print(`Starting from a copy of ${flags.in}.`);
        } else if (trajectory.startCheckpoint) {
          const store = new Checkpoints({ workspace: trajectory.session.cwd, storeDir: checkpointStoreDir(ctx.dataDir, trajectory.session.cwd) });
          if (!(await store.exportTo(trajectory.startCheckpoint, dir))) return ctx.fail(`The session's first checkpoint (${trajectory.startCheckpoint}) is gone. Give the starting files with --in <folder>.`);
          // Checkpoints hold files, not history. A git repository with one commit of them makes
          // `git status` and `git diff` answer as they did in a clean checkout.
          if (existsSync(join(trajectory.session.cwd, ".git")) || existsSync(join(trajectory.session.cwd, "..", ".git"))) gitSnapshot(dir);
          ctx.print(`Starting from the session's first checkpoint (${trajectory.startCheckpoint.slice(0, 8)}).`);
        } else return ctx.fail("The session has no checkpoint to start from. Give the starting files with --in <folder>.");
        const mode = flags.mode === "full" ? "full" : "auto-edit";
        const report = await replayTrajectory(trajectory, { dir, mode, ...(mode === "full" ? { sandbox: { enabled: false } } : {}) });
        if (flags.json) ctx.print(JSON.stringify(report, null, 2));
        else {
          ctx.print(`Replayed ${report.played} of ${report.steps} steps: ${report.same} of ${report.compared} tool results the same.`);
          for (const d of report.differences) ctx.print(`  ✗ step ${d.step} · ${d.name} (${d.callId}): ${d.firstDiff}`);
          if (report.diverged) ctx.print(`  ! ${report.diverged}`);
        }
        return report.differences.length || report.diverged ? 1 : 0;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    default:
      ctx.print(EVAL_USAGE);
      return sub ? 1 : 0;
  }
}
