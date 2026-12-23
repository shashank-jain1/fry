/**
 * Scheduled jobs (Phase 5 §7): a JSON file of jobs and a JSON-lines log of runs, under the
 * data folder. The CLI, the schedule tool and the gateway's scheduler all read and write it;
 * every change re-reads the file first and replaces it atomically.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PermissionMode } from "../permissions.js";
import { describeCron, minIntervalMinutes, nextRun, systemTimeZone } from "./cron.js";
import { parseSchedule } from "./parse.js";

/** Where a run's result goes: a chat, or a desktop notification and the run log. */
export type Delivery = { platform: string; chatId: string } | "local";

export interface Job {
  id: string;
  name: string;
  /** Five-field cron expression; absent for a one-off job. */
  schedule?: string;
  /** For a one-off job: when it runs (epoch ms). */
  at?: number;
  /** The schedule in words, as shown to the user. */
  when: string;
  timezone: string;
  /** What the run is asked; absent when a workflow runs instead. */
  prompt?: string;
  workflow?: { name: string; inputs: Record<string, unknown> };
  /** One of the user's routines, done on the screen without a model (Phase 15 §7). */
  routine?: { name: string; values: Record<string, string> };
  /** A built-in kind of job, such as the daily brief. */
  kind?: "brief";
  deliver: Delivery;
  cwd: string;
  model?: string;
  mode: PermissionMode;
  budget: { usd: number; tokens: number };
  /** A reply of [SILENT] is not delivered. */
  silent: boolean;
  enabled: boolean;
  createdAt: number;
  createdBy: "cli" | "chat" | "tui" | "gui" | "tool";
  nextRun: number;
  lastRun?: number;
  lastStatus?: "delivered" | "silent" | "failed" | "skipped";
}

export interface JobRun {
  jobId: string;
  name: string;
  at: number;
  status: "delivered" | "silent" | "failed" | "skipped";
  sessionId?: string;
  cost?: number;
  detail?: string;
}

export interface NewJob {
  when: string;
  prompt?: string;
  workflow?: { name: string; inputs?: Record<string, unknown> };
  routine?: { name: string; values?: Record<string, string> };
  kind?: "brief";
  name?: string;
  deliver: Delivery;
  cwd: string;
  model?: string;
  mode?: PermissionMode;
  budget?: { usd?: number; tokens?: number };
  silent?: boolean;
  createdBy: Job["createdBy"];
  timezone?: string;
}

export const JOB_DEFAULTS = { mode: "plan" as PermissionMode, budget: { usd: 0.5, tokens: 200_000 }, minIntervalMinutes: 5 };

/** Missed by more than this, a run is skipped rather than caught up (Phase 5 §7.3). */
export const CATCH_UP_MS = 2 * 60 * 60 * 1000;

export class JobError extends Error {}

export class JobStore {
  readonly path: string;
  readonly runsPath: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, "cron", "jobs.json");
    this.runsPath = join(dataDir, "cron", "runs.jsonl");
  }

  list(): Job[] {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as { jobs?: Job[] };
      return Array.isArray(parsed.jobs) ? parsed.jobs : [];
    } catch {
      return [];
    }
  }

  /** By full id or a unique suffix, or by exact name. */
  get(ref: string): Job | undefined {
    const jobs = this.list();
    const exact = jobs.find((j) => j.id === ref) ?? jobs.find((j) => j.name === ref);
    if (exact) return exact;
    const matches = jobs.filter((j) => j.id.endsWith(ref));
    return matches.length === 1 ? matches[0] : undefined;
  }

  /** Parse the schedule, check it, and save the job. */
  add(input: NewJob, now = Date.now()): Job {
    const timezone = input.timezone ?? systemTimeZone();
    if (!input.prompt?.trim() && !input.workflow && !input.routine && input.kind !== "brief") throw new JobError("A job needs a prompt, a workflow or a routine.");
    const parsed = parseSchedule(input.when, now, timezone);
    let next: number;
    if (parsed.kind === "cron") {
      const gap = minIntervalMinutes(parsed.cron);
      if (gap < JOB_DEFAULTS.minIntervalMinutes) throw new JobError(`Jobs run at most every ${JOB_DEFAULTS.minIntervalMinutes} minutes; "${input.when}" would run every ${gap}.`);
      next = nextRun(parsed.cron, now, timezone);
    } else {
      if (parsed.at <= now) throw new JobError(`"${input.when}" is in the past.`);
      next = parsed.at;
    }
    const id = `job_${now.toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
    const job: Job = {
      id,
      name: (input.name?.trim() || defaultName(input)).slice(0, 60),
      ...(parsed.kind === "cron" ? { schedule: parsed.cron } : { at: parsed.at }),
      when: parsed.text,
      timezone,
      ...(input.prompt?.trim() ? { prompt: input.prompt.trim() } : {}),
      ...(input.workflow ? { workflow: { name: input.workflow.name, inputs: input.workflow.inputs ?? {} } } : {}),
      ...(input.routine ? { routine: { name: input.routine.name, values: input.routine.values ?? {} } } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      deliver: input.deliver,
      cwd: input.cwd,
      ...(input.model ? { model: input.model } : {}),
      mode: input.mode ?? JOB_DEFAULTS.mode,
      budget: { usd: input.budget?.usd ?? JOB_DEFAULTS.budget.usd, tokens: input.budget?.tokens ?? JOB_DEFAULTS.budget.tokens },
      silent: input.silent ?? true,
      enabled: true,
      createdAt: now,
      createdBy: input.createdBy,
      nextRun: next,
    };
    this.update((jobs) => [...jobs, job]);
    return job;
  }

  remove(ref: string): Job {
    const job = this.need(ref);
    this.update((jobs) => jobs.filter((j) => j.id !== job.id));
    return job;
  }

  setEnabled(ref: string, enabled: boolean, now = Date.now()): Job {
    const job = this.need(ref);
    const next = enabled ? { ...job, enabled, nextRun: job.schedule ? nextRun(job.schedule, now, job.timezone) : (job.at ?? now) } : { ...job, enabled };
    this.update((jobs) => jobs.map((j) => (j.id === job.id ? next : j)));
    return next;
  }

  /**
   * Jobs to run now. A job whose time passed less than CATCH_UP_MS ago runs once; one missed
   * by longer is moved to its next time and reported as skipped.
   */
  due(now = Date.now()): { run: Job[]; skipped: Job[] } {
    const run: Job[] = [];
    const skipped: Job[] = [];
    for (const job of this.list()) {
      if (!job.enabled || job.nextRun > now) continue;
      if (now - job.nextRun > CATCH_UP_MS) skipped.push(job);
      else run.push(job);
    }
    for (const job of skipped) {
      this.finish(job.id, { at: now, status: "skipped", detail: `missed its time (${new Date(job.nextRun).toISOString()}) while nothing was running` }, now);
    }
    return { run, skipped };
  }

  /** Record a run: set the next time (or remove a one-off job) and append to the run log. */
  finish(id: string, run: Omit<JobRun, "jobId" | "name">, now = Date.now()): void {
    const job = this.list().find((j) => j.id === id);
    if (!job) return;
    this.appendRun({ jobId: id, name: job.name, ...run });
    if (!job.schedule) {
      this.update((jobs) => jobs.filter((j) => j.id !== id));
      return;
    }
    const next = nextRun(job.schedule, Math.max(now, job.nextRun), job.timezone);
    this.update((jobs) => jobs.map((j) => (j.id === id ? { ...j, nextRun: next, lastRun: run.at, lastStatus: run.status } : j)));
  }

  runs(jobRef?: string, limit = 20): JobRun[] {
    let lines: string[];
    try {
      lines = readFileSync(this.runsPath, "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
    const id = jobRef ? (this.get(jobRef)?.id ?? jobRef) : undefined;
    const runs = lines.flatMap((l) => {
      try {
        return [JSON.parse(l) as JobRun];
      } catch {
        return [];
      }
    });
    return runs.filter((r) => !id || r.jobId === id).slice(-limit);
  }

  private appendRun(run: JobRun): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    appendFileSync(this.runsPath, `${JSON.stringify(run)}\n`, { mode: 0o600 });
  }

  private need(ref: string): Job {
    const job = this.get(ref);
    if (!job) throw new JobError(`No job matches "${ref}". \`fry cron list\` shows them.`);
    return job;
  }

  private update(change: (jobs: Job[]) => Job[]): void {
    const next = change(this.list());
    mkdirSync(join(this.path, ".."), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ jobs: next }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function defaultName(input: NewJob): string {
  if (input.kind === "brief") return "daily brief";
  if (input.workflow) return `workflow ${input.workflow.name}`;
  if (input.routine) return `routine ${input.routine.name}`;
  const words = (input.prompt ?? "").replace(/\s+/g, " ").trim().split(" ").slice(0, 6).join(" ");
  return words.length > 0 ? words : "job";
}

/** A job in one line: schedule, next run, where it delivers. */
export function describeJob(job: Job, now = Date.now()): string {
  const to = job.deliver === "local" ? "this computer" : `${job.deliver.platform} ${job.deliver.chatId}`;
  const when = job.schedule ? describeCron(job.schedule) : job.when;
  const next = job.enabled ? `next ${formatWhen(job.nextRun, job.timezone, now)}` : "paused";
  return `${job.name} · ${when} (${job.timezone}) · ${next} · to ${to} · ${job.routine ? `the routine ${job.routine.name}, no model` : `${job.mode}, $${job.budget.usd.toFixed(2)} max`}`;
}

export function formatWhen(at: number, timeZone: string, now = Date.now()): string {
  const fmt = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const text = fmt.format(new Date(at)).replace(",", "");
  const mins = Math.round((at - now) / 60_000);
  const soon = Number.isFinite(now) && mins > 0 && mins < 60 ? ` (in ${mins} min)` : "";
  return `${text}${soon}`;
}

/** What a scheduled run is told, before its prompt (Phase 5 §7.3). */
export function scheduledNote(job: Job, at: number): string {
  const time = formatWhen(at, job.timezone, Number.NEGATIVE_INFINITY);
  const silent = job.silent ? " If there is nothing worth reporting, reply with exactly [SILENT] and nothing else." : "";
  return `<scheduled-run job="${job.name}" time="${time}">\nThis is a scheduled run. Nobody is watching: do the task and reply with the result, which is sent to the user.${silent}\n</scheduled-run>`;
}

/** A reply that means "nothing to report". */
export function isSilent(reply: string): boolean {
  const first = reply.trim().split("\n")[0]?.trim() ?? "";
  return /^\[SILENT\]\.?$/i.test(first) || reply.trim() === "";
}

export const BRIEF_PROMPT = `Write my daily brief. Keep it short and skimmable, with a heading per section, and leave out any section that is empty:
1. Today: the date and day of the week.
2. Scheduled jobs: what ran since yesterday (use the schedule tool's list action; failures first).
3. Reminders: entries in my memory that mention dates or things to do soon.
4. Projects: for each folder listed in my memory or instructions as one I work on, uncommitted changes and the last few commits (read-only git commands).
5. Anything my connected tools (calendar, mail, issues) show for today, if such tools are available.
If every section is empty, reply with exactly [SILENT].`;
