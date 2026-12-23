/**
 * `fry cron …` (Phase 5 §7.4): create, list and manage scheduled jobs. Jobs run inside
 * `fry gateway`; `fry cron run <id>` runs one now, in the foreground.
 */
import { resolve } from "node:path";
import { type Delivery, describeJob, formatWhen, type Job, JobError, type JobStore, PERMISSION_MODES, type PermissionMode, ScheduleError, CronError } from "@fry/core";
import { parseDelivery } from "./gateway/webhooks.js";

export const CRON_USAGE = `fry cron add "<when>" "<prompt>"   Schedule a prompt, e.g. fry cron add "every weekday at 9am" "summarise my open PRs"
    --to telegram:<chat>|local   where the result goes (default: your Telegram chat when paired, else this computer)
    --name <name> --cwd <folder> --model <model> --mode plan|ask|auto-edit|auto|full --budget <usd>
    --workflow <name> [-i key=value …]   run a workflow instead of a prompt
    --routine <name> [-i key=value …]    do one of your routines on the screen, without a model
    --loud                       always deliver, even a "[SILENT]" (nothing to report) reply
fry cron brief "<when>"            The daily brief, e.g. fry cron brief "every day at 8am"
fry cron list                      Jobs and their next runs
fry cron rm|pause|resume <id>
fry cron run <id>                  Run a job now
fry cron log [id]                  Recent runs`;

export interface CronCommandContext {
  jobs: JobStore;
  cwd: string;
  print(line: string): void;
  /** The owner's chat, when someone is paired; the default destination. */
  ownerChat?: Delivery;
  /** Whether a gateway is running to run jobs. */
  gatewayRunning: boolean;
  /** Why a routine cannot be scheduled. */
  routineProblem?(name: string, values: Record<string, string>): string | undefined;
  /** Runs a job now; absent: `run` is not offered. */
  runNow?(job: Job): Promise<{ status: string; text: string }>;
  now?: () => number;
}

export interface CronFlags {
  to?: string;
  name?: string;
  cwd?: string;
  model?: string;
  mode?: string;
  budget?: string;
  workflow?: string;
  routine?: string;
  loud?: boolean;
  input?: string[];
}

export async function cronCommand(args: readonly string[], flags: CronFlags, ctx: CronCommandContext): Promise<number> {
  const [sub = "list", ...rest] = args;
  const { jobs, print } = ctx;
  const now = ctx.now?.() ?? Date.now();
  const fail = (text: string, code = 1) => {
    print(text);
    return code;
  };
  try {
    switch (sub) {
      case "add":
      case "brief": {
        const brief = sub === "brief";
        const [when, ...promptWords] = rest;
        const prompt = promptWords.join(" ").trim();
        if (!when || (!brief && !prompt && !flags.workflow && !flags.routine)) return fail(CRON_USAGE, 2);
        if (flags.mode && !PERMISSION_MODES.includes(flags.mode as PermissionMode)) return fail(`--mode must be one of: ${PERMISSION_MODES.join(", ")}`, 2);
        const budget = flags.budget !== undefined ? Number(flags.budget) : undefined;
        if (budget !== undefined && !(budget > 0)) return fail("--budget is a number of US dollars, such as 0.5.", 2);
        const inputs: Record<string, string> = {};
        for (const pair of flags.input ?? []) {
          const eq = pair.indexOf("=");
          if (eq <= 0) return fail(`Inputs are key=value; "${pair}" is not.`, 2);
          inputs[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
        if (flags.routine) {
          if (prompt || flags.workflow) return fail("--routine runs in place of a prompt or a workflow.", 2);
          const problem = ctx.routineProblem ? ctx.routineProblem(flags.routine, inputs) : "Routines are not available here.";
          if (problem) return fail(problem);
        }
        const deliver = parseDelivery(flags.to, ctx.ownerChat ?? "local");
        const job = jobs.add(
          {
            when,
            ...(prompt ? { prompt } : {}),
            ...(flags.workflow ? { workflow: { name: flags.workflow, inputs } } : {}),
            ...(flags.routine ? { routine: { name: flags.routine, values: inputs } } : {}),
            ...(brief ? { kind: "brief" as const } : {}),
            ...(flags.name ? { name: flags.name } : {}),
            deliver,
            cwd: flags.cwd ? resolve(ctx.cwd, flags.cwd) : ctx.cwd,
            ...(flags.model ? { model: flags.model } : {}),
            ...(flags.mode ? { mode: flags.mode as PermissionMode } : {}),
            ...(budget !== undefined ? { budget: { usd: budget } } : {}),
            silent: !flags.loud,
            createdBy: "cli",
          },
          now,
        );
        print(`Scheduled ${job.id}: ${describeJob(job, now)}`);
        if (!ctx.gatewayRunning) print("Jobs run while `fry gateway` is running; it is not running now.");
        return 0;
      }
      case "list": {
        const all = jobs.list();
        if (all.length === 0) {
          print('No scheduled jobs. Add one: fry cron add "every weekday at 9am" "…"');
          return 0;
        }
        for (const j of all) print(`${j.id}  ${describeJob(j, now)}${j.lastStatus ? ` · last ${j.lastStatus}${j.lastRun ? ` ${formatWhen(j.lastRun, j.timezone, now)}` : ""}` : ""}`);
        if (!ctx.gatewayRunning) print("\nNothing runs them now: start `fry gateway` (or install it as a service: `fry gateway --print-service`).");
        return 0;
      }
      case "rm":
      case "remove":
      case "delete": {
        if (!rest[0]) return fail("Usage: fry cron rm <id>", 2);
        const job = jobs.remove(rest[0]);
        print(`Removed ${job.id} (${job.name}).`);
        return 0;
      }
      case "pause":
      case "resume": {
        if (!rest[0]) return fail(`Usage: fry cron ${sub} <id>`, 2);
        const job = jobs.setEnabled(rest[0], sub === "resume", now);
        print(`${sub === "resume" ? "Resumed" : "Paused"}: ${describeJob(job, now)}`);
        return 0;
      }
      case "run": {
        if (!rest[0]) return fail("Usage: fry cron run <id>", 2);
        const job = jobs.get(rest[0]);
        if (!job) return fail(`No job matches "${rest[0]}".`);
        if (!ctx.runNow) return fail("Running jobs is not available here.");
        process.stderr.write(`Running ${job.name}…\n`);
        const outcome = await ctx.runNow(job);
        print(outcome.status === "silent" ? "The run had nothing to report ([SILENT]); nothing was sent." : outcome.status === "failed" ? `Failed: ${outcome.text}` : `Delivered${job.deliver === "local" ? "" : ` to ${job.deliver.platform}`}:\n\n${outcome.text}`);
        return outcome.status === "failed" ? 1 : 0;
      }
      case "log":
      case "runs": {
        const runs = jobs.runs(rest[0], 30);
        if (runs.length === 0) {
          print("No runs yet.");
          return 0;
        }
        for (const r of runs) print(`${new Date(r.at).toISOString().slice(0, 16).replace("T", " ")}  ${r.status.padEnd(9)} ${r.name}${r.cost ? `  $${r.cost.toFixed(4)}` : ""}${r.sessionId ? `  ${r.sessionId.slice(-8)}` : ""}${r.detail ? `  ${r.detail}` : ""}`);
        return 0;
      }
      default:
        return fail(CRON_USAGE, 2);
    }
  } catch (error) {
    if (error instanceof JobError || error instanceof ScheduleError || error instanceof CronError || error instanceof Error) return fail(error.message);
    throw error;
  }
}
