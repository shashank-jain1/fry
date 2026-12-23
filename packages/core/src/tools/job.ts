import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { cleanOutput } from "./bash.js";
import { type BackgroundJob, type Tool, type ToolContext, ToolError, type ToolOutput } from "./types.js";

interface Args {
  action: "list" | "read" | "wait" | "stop";
  id?: string;
  text?: string;
  timeout?: number;
}

const DEFAULT_WAIT_S = 30;
const MAX_WAIT_S = 600;
const LOOK_MS = 100;
/** How long a stopped job may take to end before Fry says it has not. */
const STOP_MS = 5000;
/** New output shown at once; the file has the rest. */
const SHOW_CHARS = 8000;
const MAX_LOOK_BYTES = 4_000_000;

/**
 * Background jobs (Phase 13 §9): the same on every system, in the sandbox or not, where reading
 * a log file and `kill` are not. A wait ends when the text appears, the job ends or time is up.
 */
export const jobTool: Tool<Args> = {
  name: "job",
  // Waits for a job started in the same step, unlike "meta".
  kind: "read",
  description: "Background jobs started with bash. wait: until text appears in the output (\"Listening on\"), or without text until the job ends. read: output since you last looked. stop. list.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "read", "wait", "stop"] },
      id: { type: "string", description: "Job id; may be left out when only one runs" },
      text: { type: "string", description: "For wait" },
      timeout: { type: "number", description: `For wait, seconds; default ${DEFAULT_WAIT_S}, max ${MAX_WAIT_S}` },
    },
    required: ["action"],
  },
  describe(args) {
    const id = args.id ?? "";
    const title = args.action === "list" ? "List background jobs" : args.action === "wait" ? `Wait for ${id || "the job"}${args.text ? `: "${args.text}"` : " to end"}` : `${args.action === "stop" ? "Stop" : "Read"} ${id || "the job"}`;
    return { subject: args.action, paths: [], title, permission: "meta" };
  },
  async execute(args, ctx) {
    const jobs = [...ctx.state.jobs.values()];
    if (args.action === "list") {
      const rows = jobs.map((j) => `${j.id}  ${stateOf(j)}  ${j.command.split("\n")[0]!.slice(0, 120)}\n  output: ${j.logPath}`);
      return { content: rows.join("\n") || "No background jobs in this session.", details: { jobs: jobs.length } };
    }
    const job = pick(jobs, args.id);
    if (args.action === "read") return shown(job, news(job));
    if (args.action === "stop") {
      if (job.exitCode === undefined) {
        job.kill();
        await until(() => job.exitCode !== undefined, STOP_MS, ctx);
      }
      return shown(job, news(job), job.exitCode === undefined ? `${job.id} was told to stop but has not ended yet.` : `${job.id} is stopped.`);
    }
    return wait(job, args, ctx);
  },
};

async function wait(job: BackgroundJob, args: Args, ctx: ToolContext): Promise<ToolOutput> {
  const seconds = Math.min(Math.max(args.timeout ?? DEFAULT_WAIT_S, 1), MAX_WAIT_S);
  const wanted = args.text;
  // Text that came before counts too: the job may have been quicker than the model.
  const found = () => wanted !== undefined && look(job, 0).text.includes(wanted);
  let end = await until(() => (found() ? "text" : job.exitCode !== undefined ? "ended" : undefined), seconds * 1000, ctx);
  // The last lines may arrive with the end.
  if (end === "ended" && found()) end = "text";
  const quoted = wanted === undefined ? "" : `"${wanted}"`;
  const head =
    end === "text"
      ? `${quoted} is in the output of ${job.id}, which ${job.exitCode === undefined ? "is still running" : `has ended (${stateOf(job)})`}.`
      : end === "ended"
        ? `${job.id} ended (${stateOf(job)})${wanted === undefined ? "." : ` without ${quoted}.`}`
        : end === "interrupted"
          ? `Stopped waiting for ${job.id}; it is still running.`
          : `${job.id} is still running after ${seconds} s${wanted === undefined ? "." : ` and ${quoted} has not appeared.`}`;
  const failed = end === "ended" ? wanted !== undefined || job.exitCode !== 0 : end === undefined && wanted !== undefined;
  return { ...shown(job, news(job), head), isError: failed };
}

function pick(jobs: readonly BackgroundJob[], id: string | undefined): BackgroundJob {
  const known = jobs.map((j) => j.id).join(", ") || "none";
  if (id) {
    const job = jobs.find((j) => j.id === id);
    if (!job) throw new ToolError(`There is no job ${id}. Jobs: ${known}.`);
    return job;
  }
  const running = jobs.filter((j) => j.exitCode === undefined);
  const only = running.length === 1 ? running[0] : jobs.length === 1 ? jobs[0] : undefined;
  if (!only) throw new ToolError(jobs.length === 0 ? "No background jobs in this session. Start one with bash and background: true." : `Say which job with id. Jobs: ${known}.`);
  return only;
}

function stateOf(job: BackgroundJob): string {
  return job.exitCode === undefined ? "running" : job.exitCode === null ? "stopped by a signal" : `exit code ${job.exitCode}`;
}

/** Look every so often until `done` gives something, time is up, or the user wants an answer now. */
async function until<T>(done: () => T | undefined | false, ms: number, ctx: ToolContext): Promise<T | "interrupted" | undefined> {
  const end = performance.now() + ms;
  let interrupted = false;
  const { detachable } = ctx.state;
  // A message from the user ends a wait as it does a command's: the job goes on.
  detachable.set(ctx.callId, () => {
    interrupted = true;
  });
  try {
    for (;;) {
      const got = done();
      if (got) return got;
      if (interrupted || ctx.signal.aborted) return "interrupted";
      if (performance.now() >= end) return undefined;
      await new Promise((r) => setTimeout(r, LOOK_MS));
    }
  } finally {
    detachable.delete(ctx.callId);
  }
}

/** A job's output from a byte on, at most the last 4 MB of it. */
function look(job: BackgroundJob, from: number): { text: string; end: number } {
  let fd: number;
  try {
    fd = openSync(job.logPath, "r");
  } catch {
    return { text: "", end: from };
  }
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(from, size - MAX_LOOK_BYTES);
    const buffer = Buffer.alloc(Math.max(0, size - start));
    const read = readSync(fd, buffer, 0, buffer.length, start);
    return { text: buffer.subarray(0, read).toString("utf8"), end: start + read };
  } finally {
    closeSync(fd);
  }
}

/** What came since the model last looked. */
function news(job: BackgroundJob): string {
  const { text, end } = look(job, job.seenTo ?? 0);
  job.seenTo = end;
  return cleanOutput(text);
}

function shown(job: BackgroundJob, text: string, head = `${job.id}: ${stateOf(job)}.`): ToolOutput {
  // The model knows how it ended, so nobody needs to tell it again.
  if (job.exitCode !== undefined) job.told = true;
  const cut = text.length > SHOW_CHARS ? `[… ${text.length - SHOW_CHARS} characters before this; all of it is in ${job.logPath}]\n${text.slice(-SHOW_CHARS)}` : text;
  return { content: `${head}\n\n${cut || "(no new output)"}`, details: { jobId: job.id, running: job.exitCode === undefined, exitCode: job.exitCode ?? null } };
}
