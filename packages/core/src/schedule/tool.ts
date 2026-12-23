import type { PermissionMode } from "../permissions.js";
import { type Tool, ToolError } from "../tools/types.js";
import { describeJob, JobError } from "./jobs.js";
import { ScheduleError } from "./parse.js";
import { CronError } from "./cron.js";

interface Args {
  action: "create" | "list" | "remove" | "pause" | "resume";
  when?: string;
  prompt?: string;
  routine?: string;
  values?: Record<string, string>;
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
  offer: "agents",
  kind: "exec",
  description: [
    "Schedule a prompt to run later or repeatedly, in a fresh session; its reply is sent to the user (to this chat when talking through a chat app).",
    'action: create (when = a phrase like "every weekday at 9am", "every 2 hours", "tomorrow at 18:00", "in 20 minutes", or a cron expression; prompt = what the run should do, written to stand alone), list, remove/pause/resume (id).',
    "Give routine (and values it needs) in place of prompt to do one of the user's routines on their screen, without a model.",
    "Runs are read-only (plan mode) unless mode says otherwise; each has a budget (budget_usd, default 0.50).",
    "By default a run that finds nothing worth reporting stays silent; set report_always for reminders that must always arrive.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "list", "remove", "pause", "resume"] },
      when: { type: "string", description: "When to run, in words or as a cron expression" },
      prompt: { type: "string", description: "What each run should do" },
      routine: { type: "string", description: "A routine of the user's to do, in place of prompt" },
      values: { type: "object", description: "What the routine needs, by name", additionalProperties: { type: "string" } },
      name: { type: "string", description: "A short name for the job" },
      mode: { type: "string", enum: ["plan", "ask", "auto-edit", "auto", "full"], description: "Permission mode for runs; default plan" },
      budget_usd: { type: "number", description: "Most a run may spend, in US dollars" },
      report_always: { type: "boolean", description: "Always send the reply, even when there is nothing new" },
      id: { type: "string", description: "The job for remove, pause and resume" },
    },
    required: ["action"],
  },
  describe(args) {
    if (args.action === "create") {
      return { subject: `create ${args.when ?? ""}`, paths: [], title: args.routine ? `Schedule your routine ${args.routine} ${args.when ?? ""}: it uses your screen then` : `Schedule "${args.name ?? args.prompt?.slice(0, 60) ?? "a job"}" ${args.when ?? ""} (${args.mode ?? "plan"} mode)`, permission: "exec" };
    }
    if (args.action === "resume") return { subject: `resume ${args.id ?? ""}`, paths: [], title: `Resume scheduled job ${args.id ?? ""}`, permission: "exec" };
    if (args.action === "list") return { subject: "list", paths: [], title: "List scheduled jobs", permission: "meta" };
    // Removing or pausing a job changes what runs later, so it is asked like creating one.
    return { subject: `${args.action} ${args.id ?? ""}`.trim(), paths: [], title: `${args.action[0]!.toUpperCase()}${args.action.slice(1)} scheduled job ${args.id ?? ""}`, permission: "exec" };
  },
  async execute(args, ctx) {
    const jobs = ctx.state.services?.jobs;
    if (!jobs) throw new ToolError("Scheduling is not available in this session.");
    const { store, defaults } = jobs;
    const sameDelivery = (a: typeof defaults.deliver, b: typeof defaults.deliver) => (a === "local" || b === "local" ? a === b : a.platform === b.platform && a.chatId === b.chatId);
    const visible = (j: { deliver: typeof defaults.deliver }) => defaults.scope !== "own" || sameDelivery(j.deliver, defaults.deliver);
    try {
      switch (args.action) {
        case "create": {
          if (!args.when?.trim()) throw new ToolError("create needs when.");
          const values = Object.fromEntries(Object.entries(args.values ?? {}).map(([k, v]) => [k, String(v)]));
          if (args.routine) {
            // The screen is the owner's.
            if (!jobs.routineProblem || defaults.scope === "own") throw new ToolError("Routines cannot be scheduled from here.");
            const problem = jobs.routineProblem(args.routine, values);
            if (problem) throw new ToolError(problem);
          } else if (!args.prompt?.trim()) throw new ToolError("create needs prompt or routine.");
          const job = store.add({
            when: args.when,
            ...(args.routine ? { routine: { name: args.routine, values } } : { prompt: args.prompt! }),
            ...(args.name ? { name: args.name } : {}),
            deliver: defaults.deliver,
            cwd: defaults.cwd,
            ...(defaults.model ? { model: defaults.model } : {}),
            ...(args.mode ? { mode: clampMode(args.mode, defaults.maxMode) } : {}),
            ...(args.budget_usd !== undefined ? { budget: { usd: Math.min(Math.max(args.budget_usd, 0.01), 20) } } : {}),
            silent: !args.report_always,
            createdBy: defaults.createdBy,
          });
          const note = jobs.running ? "" : " Jobs run while `fry gateway` is running; it is not running now.";
          return { content: `Scheduled ${job.id}: ${describeJob(job)}.${note}`, details: { job } };
        }
        case "list": {
          const all = store.list().filter(visible);
          if (all.length === 0) return { content: "No scheduled jobs." };
          return { content: all.map((j) => `${j.id} · ${describeJob(j)}${j.lastStatus ? ` · last: ${j.lastStatus}` : ""}`).join("\n") };
        }
        case "remove":
        case "pause":
        case "resume": {
          if (!args.id) throw new ToolError(`${args.action} needs id.`);
          const target = store.list().find((j) => j.id === args.id || j.id.endsWith(args.id!));
          if (target && !visible(target)) throw new ToolError(`No job ${args.id} here.`);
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

const MODE_RANK: Record<string, number> = { plan: 0, ask: 1, "auto-edit": 2, auto: 3, full: 4 };

/** The narrower of two modes; `auto` and `ask` both sit below `full`. */
export function clampMode<M extends string>(mode: M, max: M | undefined): M {
  if (!max) return mode;
  return (MODE_RANK[mode] ?? 0) > (MODE_RANK[max] ?? 0) ? max : mode;
}
