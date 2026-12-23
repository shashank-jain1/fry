/** The jobs of one scheduler, in memory: what is due, and when each comes next. */
import { nextRun } from "./cron.js";
import { parseSchedule } from "./parse.js";

export class Jobs {
  jobs = [];

  add(name, when, now, timezone) {
    const parsed = parseSchedule(when, now, timezone);
    const job =
      parsed.kind === "cron"
        ? { name, schedule: parsed.cron, when: parsed.text, timezone, nextRun: nextRun(parsed.cron, now, timezone) }
        : { name, when: parsed.text, timezone, nextRun: parsed.at };
    this.jobs.push(job);
    return job;
  }

  /** The names of the jobs due at `now`, earliest first. Each is moved on to its next run. */
  due(now) {
    const ready = this.jobs.filter((j) => j.nextRun !== undefined && j.nextRun <= now).sort((a, b) => a.nextRun - b.nextRun);
    for (const job of ready) job.nextRun = job.schedule ? nextRun(job.schedule, now, job.timezone) : undefined;
    return ready.map((j) => j.name);
  }
}
