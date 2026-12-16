/**
 * Runs due jobs (Phase 5 §7.3): ticks every 30 seconds, runs each due job once, never two
 * runs of the same job at a time, and records every run.
 */
import type { Job, JobStore } from "@fry/core";
import type { RunOutcome } from "./core.js";

export interface SchedulerOptions {
  jobs: JobStore;
  run(job: Job, at: number): Promise<RunOutcome>;
  now?: () => number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** Called after every tick, e.g. to refresh the gateway's heartbeat. */
  onTick?: () => void;
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined;
  private readonly running = new Map<string, Promise<void>>();
  private ticking: Promise<void> | undefined;

  constructor(private readonly opts: SchedulerOptions) {}

  start(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs ?? 30_000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking;
    await Promise.allSettled(this.running.values());
  }

  /** Start every due job that is not already running. Resolves once they are started, not finished. */
  tick(): Promise<void> {
    this.ticking ??= this.doTick().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  /** Wait for the runs started so far. */
  async idle(): Promise<void> {
    await this.ticking;
    await Promise.allSettled(this.running.values());
  }

  private async doTick(): Promise<void> {
    const now = (this.opts.now ?? Date.now)();
    const log = this.opts.log ?? (() => {});
    const { run, skipped } = this.opts.jobs.due(now);
    for (const job of skipped) log(`cron: skipped "${job.name}": it was due ${new Date(job.nextRun).toISOString()}, more than 2 hours ago`);
    for (const job of run) {
      if (this.running.has(job.id)) continue;
      log(`cron: running "${job.name}" (${job.id})`);
      const task = this.opts
        .run(job, now)
        .then((outcome) => {
          this.opts.jobs.finish(job.id, { at: now, status: outcome.status, ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}), cost: outcome.cost, ...(outcome.status === "failed" ? { detail: outcome.text.slice(0, 300) } : {}) }, (this.opts.now ?? Date.now)());
          log(`cron: "${job.name}" ${outcome.status}${outcome.cost ? ` · $${outcome.cost.toFixed(4)}` : ""}`);
        })
        .catch((error) => {
          const detail = error instanceof Error ? error.message : String(error);
          this.opts.jobs.finish(job.id, { at: now, status: "failed", detail: detail.slice(0, 300) }, (this.opts.now ?? Date.now)());
          log(`cron: "${job.name}" failed: ${detail}`);
        })
        .finally(() => this.running.delete(job.id));
      this.running.set(job.id, task);
    }
    this.opts.onTick?.();
  }
}
