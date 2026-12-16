import type { PermissionMode } from "../permissions.js";
import { type Tool, ToolError } from "../tools/types.js";
import { describeJob, JobError } from "./jobs.js";
import { ScheduleError } from "./parse.js";
import { CronError } from "./cron.js";

interface Args {
  action: "create" | "list" | "remove" | "pause" | "resume";
  when?: string;
  prompt?: string;
  name?: string;
  mode?: PermissionMode;
  budget_usd?: number;
  report_always?: boolean;
  id?: string;
}

/**
 * Lets the model schedule work from a conversation (Phase 5 §7.4): "remind me every evening",
 * "check the build every morning". Creating or resuming a job asks first, because a job runs
 * prompts later with nobody watching; listing, pausing and removing do not.
 */
export const scheduleTool: Tool<Args> = {
  name: "schedule",
  kind: "exec",
  description: [
    "Schedule a prompt to run later or repeatedly, in a fresh session; its reply is sent to the user (to this chat when talking through a chat app).",
    'action: create (when = a phrase like "every weekday at 9am", "every 2 hours", "tomorrow at 18:00", "in 20 minutes", or a cron expression; prompt = what the run should do, written to stand alone), list, remove/pause/resume (id).',
    "Runs are read-only (plan mode) unless mode says otherwise; each has a budget (budget_usd, default 0.50).",
    "By default a run that finds nothing worth reporting stays silent; set report_always for reminders that must always arrive.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "list", "remove", "pause", "resume"] },
      when: { type: "string", description: "When to run, in words or as a cron expression" },
      prompt: { type: "string", description: "What each run should do" },
      name: { type: "string", description: "A short name for the job" },
      mode: { type: "string", enum: ["plan", "ask", "auto-edit", "full"], description: "Permission mode for runs; default plan" },
      budget_usd: { type: "number", description: "Most a run may spend, in US dollars" },
      report_always: { type: "boolean", description: "Always send the reply, even when there is nothing new" },
      id: { type: "string", description: "The job for remove, pause and resume" },
    },
    required: ["action"],
  },
  describe(args) {
    if (args.action === "create") {
      return { subject: `create ${args.when ?? ""}`, paths: [], title: `Schedule "${args.name ?? args.prompt?.slice(0, 60) ?? "a job"}" ${args.when ?? ""} (${args.mode ?? "plan"} mode)`, permission: "exec" };
    }
    if (args.action === "resume") return { subject: `resume ${args.id ?? ""}`, paths: [], title: `Resume scheduled job ${args.id ?? ""}`, permission: "exec" };
    return { subject: `${args.action} ${args.id ?? ""}`.trim(), paths: [], title: args.action === "list" ? "List scheduled jobs" : `${args.action[0]!.toUpperCase()}${args.action.slice(1)} scheduled job ${args.id ?? ""}`, permission: "meta" };
  },
  async execute(args, ctx) {
    const jobs = ctx.state.services?.jobs;
    if (!jobs) throw new ToolError("Scheduling is not available in this session.");
    const { store, defaults } = jobs;
    try {
      switch (args.action) {
        case "create": {
          if (!args.when?.trim()) throw new ToolError("create needs when.");
          if (!args.prompt?.trim()) throw new ToolError("create needs prompt.");
          const job = store.add({
            when: args.when,
            prompt: args.prompt,
            ...(args.name ? { name: args.name } : {}),
            deliver: defaults.deliver,
            cwd: defaults.cwd,
            ...(defaults.model ? { model: defaults.model } : {}),
            ...(args.mode ? { mode: args.mode } : {}),
            ...(args.budget_usd !== undefined ? { budget: { usd: Math.min(Math.max(args.budget_usd, 0.01), 20) } } : {}),
            silent: !args.report_always,
            createdBy: defaults.createdBy,
          });
          const note = jobs.running ? "" : " Jobs run while `fry gateway` is running; it is not running now.";
          return { content: `Scheduled ${job.id}: ${describeJob(job)}.${note}`, details: { job } };
        }
        case "list": {
          const all = store.list();
          if (all.length === 0) return { content: "No scheduled jobs." };
          return { content: all.map((j) => `${j.id} · ${describeJob(j)}${j.lastStatus ? ` · last: ${j.lastStatus}` : ""}`).join("\n") };
        }
        case "remove":
        case "pause":
        case "resume": {
          if (!args.id) throw new ToolError(`${args.action} needs id.`);
          if (args.action === "remove") return { content: `Removed ${store.remove(args.id).name}.` };
          const job = store.setEnabled(args.id, args.action === "resume");
          return { content: `${args.action === "resume" ? "Resumed" : "Paused"}: ${describeJob(job)}.` };
        }
        default:
          throw new ToolError(`Unknown action "${String(args.action)}".`);
      }
    } catch (error) {
      if (error instanceof JobError || error instanceof ScheduleError || error instanceof CronError) throw new ToolError(error.message);
      throw error;
    }
  },
};
