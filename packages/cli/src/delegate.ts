import { parseArgs } from "node:util";
import {
  type AgentBackendHost,
  cleanWorktrees,
  describeRun,
  dirtyFiles,
  gitRoot,
  keptBranches,
  loadWorkflow,
  startWorkflow,
  type ManagerOptions,
  type ManagerResult,
  type ModelInfo,
  type PermissionMode,
  runManager,
  shortId,
  TaskBoard,
  type TaskRow,
  type WorkflowRun,
} from "@fry/core";
import { drive, type WorkflowContext, workflowHost } from "./workflows.js";

/**
 * `fry delegate` (docs/phases/phase-4-models-and-agents.md §7.1): manager mode from the
 * command line. The run is the built-in `manager` workflow, so `fry workflow runs` lists it
 * and `fry workflow resume <id>` (or `fry delegate --resume <id>`) continues it.
 */

/** Options `fry delegate` takes; main's own parseArgs must accept them too (spread this into its options). */
export const DELEGATE_OPTIONS = {
  agents: { type: "string" },
  check: { type: "string", multiple: true },
  review: { type: "boolean" },
  retries: { type: "string" },
  clean: { type: "boolean" },
  task: { type: "string", multiple: true },
  "no-split": { type: "boolean" },
} as const;

export interface DelegateContext {
  workflow: WorkflowContext;
  /** The model for planning when the planner role is unset, and for Fry workers. */
  model: ModelInfo;
  mode: PermissionMode;
  /** Fry's data folder (fryPaths().data): worktrees go under `<dataDir>/worktrees`. */
  dataDir: string;
  /** Resolves `role:<name>`, `agent/<id>` and aliases: build it with createModelResolver and the config's roles. */
  resolveModel?: (ref: string) => ModelInfo | undefined;
  /** External agents `--agents` may name. */
  agentBackends?: AgentBackendHost;
  /** The project's `.fry/settings.json` "checks", used when no --check is given. */
  checks?: string[];
  print: (s: string) => void;
  /** Progress lines; stderr by default. */
  status?: (s: string) => void;
}

/** What `fry delegate` and `/delegate` were asked to do. */
export interface DelegateRequest {
  manager?: ManagerOptions;
  clean?: boolean;
  /** A run to resume. */
  resume?: string;
}

/**
 * Parse `delegate` arguments: `<goal> [--agents a,b] [--check cmd]… [--review] [--retries n]
 * [--task t]… [--no-split] [--clean]`. Global flags (--mode, --model, --effort, --resume) are
 * accepted and ignored here except --resume. Throws with a usage message.
 */
export function parseDelegateArgs(args: string[], defaults: { checks?: string[] } = {}): DelegateRequest {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...DELEGATE_OPTIONS,
      mode: { type: "string" },
      model: { type: "string", short: "m" },
      effort: { type: "string", short: "e" },
      resume: { type: "string", short: "r" },
    },
  });
  if (values.clean) return { clean: true };
  if (values.resume) return { resume: values.resume };
  const goal = positionals.join(" ").trim();
  const tasks = values.task ?? [];
  if (!goal && tasks.length === 0) throw new Error(DELEGATE_USAGE);
  const retries = values.retries === undefined ? undefined : Number(values.retries);
  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0 || retries > 3)) throw new Error("--retries must be a whole number from 0 to 3.");
  const agents = (values.agents ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  const checks = values.check ?? defaults.checks ?? [];
  return {
    manager: {
      goal: goal || tasks.join("; "),
      ...(tasks.length > 0 ? { tasks } : {}),
      ...(agents.length > 0 ? { agents } : {}),
      ...(checks.length > 0 ? { checks } : {}),
      ...(values.review ? { review: true } : {}),
      ...(retries !== undefined ? { retries } : {}),
      ...(values["no-split"] ? { split: false } : {}),
    },
  };
}

/** Split a `/delegate` line the way a shell would (quotes group words), then parse it. */
export function parseDelegateLine(line: string, defaults: { checks?: string[] } = {}): DelegateRequest {
  return parseDelegateArgs(splitLine(line), defaults);
}

/** `/goal <condition> [--check cmd] [--max n]` → inputs for the built-in `goal` workflow. */
export function parseGoalLine(line: string): { goal: string; check?: string; max?: number } {
  const { values, positionals } = parseArgs({ args: splitLine(line), allowPositionals: true, options: { check: { type: "string" }, max: { type: "string" } } });
  const goal = positionals.join(" ").trim();
  if (!goal) throw new Error('Usage: /goal <condition> [--check "<command>"] [--max 5]');
  const max = values.max === undefined ? undefined : Number(values.max);
  if (max !== undefined && (!Number.isInteger(max) || max < 1 || max > 20)) throw new Error("--max must be a whole number from 1 to 20.");
  return { goal, ...(values.check ? { check: values.check } : {}), ...(max !== undefined ? { max } : {}) };
}

function splitLine(line: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (const m of line.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3]!));
  return out;
}

export const DELEGATE_USAGE = `Usage: fry delegate <goal> [--agents a,b] [--check "<cmd>"]... [--review] [--retries n] [--task "<task>"]... [--no-split]
       fry delegate --clean        remove kept fry/* branches and leftover worktrees
       fry delegate --resume <run> continue a stopped run`;

/** `fry delegate …`. Returns the exit code: 0 when every task merged (or --clean worked). */
export async function delegateCommand(args: string[], ctx: DelegateContext): Promise<number> {
  const status = ctx.status ?? ((s: string) => void process.stderr.write(`${s}\n`));
  let request: DelegateRequest;
  try {
    request = parseDelegateArgs(args, ctx.checks ? { checks: ctx.checks } : {});
  } catch (error) {
    ctx.print(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const cwd = ctx.workflow.cwd;
  try {
    await gitRoot(cwd);
  } catch {
    ctx.print("fry delegate works in a git repository: each task gets a worktree and a branch.");
    return 1;
  }
  if (request.clean) {
    const kept = await keptBranches(cwd);
    const done = await cleanWorktrees(cwd, ctx.dataDir);
    ctx.print(`Removed ${done.worktrees.length} worktree${done.worktrees.length === 1 ? "" : "s"} and ${done.branches.length} branch${done.branches.length === 1 ? "" : "es"}${kept.length ? `: ${done.branches.join(", ")}` : ""}.`);
    return 0;
  }

  const host = {
    ...workflowHost(ctx.workflow, ctx.model, ctx.mode),
    dataDir: ctx.dataDir,
    ...(ctx.resolveModel ? { resolveModel: ctx.resolveModel } : {}),
    ...(ctx.agentBackends ? { agentBackends: ctx.agentBackends } : {}),
  };
  let run: WorkflowRun;
  try {
    if (request.resume) {
      const row = ctx.workflow.base.log.findSession(request.resume);
      const summary = row ? describeRun(ctx.workflow.base.log, row.id) : undefined;
      if (!row || summary?.name !== "manager") throw new Error(`No manager run matches "${request.resume}". \`fry workflow runs\` lists them.`);
      run = runManager(host, { goal: String(summary.inputs.goal ?? "") }, { resumeRunId: row.id });
    } else {
      const dirty = await dirtyFiles(cwd);
      if (dirty.length > 0) status(`warning: uncommitted changes in ${dirty.slice(0, 5).join(", ")}; workers start from the last commit and nothing will be merged until the checkout is clean.`);
      run = runManager(host, request.manager!);
    }
  } catch (error) {
    ctx.print(error instanceof Error ? error.message : String(error));
    return 1;
  }
  status(`${request.resume ? "Resuming" : "Delegating"} (run ${shortId(run.id)}, mode ${ctx.mode})`);
  const board = new TaskBoard();
  const shown = new Map<string, string>();
  const off = run.subscribe((e) => {
    if (!board.apply(e) || e.type !== "task") return;
    const row = board.rows().find((r) => r.id === e.task.id);
    if (!row) return;
    const line = boardLine(row);
    if (shown.get(row.id) !== `${row.status}`) {
      shown.set(row.id, row.status);
      status(line);
    }
  });
  let result: Awaited<WorkflowRun["done"]>;
  try {
    result = await drive(run);
  } finally {
    off();
  }
  const out = result.output as ManagerResult | undefined;
  if (out?.report) ctx.print(out.report);
  status(`Delegation ${result.status}${result.error && result.error !== result.status ? `: ${result.error}` : ""} · $${result.cost.toFixed(4)} · run ${shortId(run.id)}`);
  if (result.status === "stopped") status(`Resume with: fry delegate --resume ${shortId(run.id)}`);
  return result.status === "done" && out && out.failed === 0 && out.merged === out.tasks.length ? 0 : 1;
}

/** One task-board row as text: `t1  working   acp:claude  Add retry  · read src/http.ts · 0:42 · $0.0123`. */
export function boardLine(row: TaskRow, now = Date.now()): string {
  const elapsed = row.startedAt ? Math.round(((row.endedAt ?? now) - row.startedAt) / 1000) : 0;
  const time = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`;
  const parts = [`${row.id.padEnd(4)} ${row.status.padEnd(9)} ${row.agent.padEnd(14)} ${row.title}`];
  if (row.tool) parts.push(row.tool);
  parts.push(time, `$${row.cost.toFixed(4)}`);
  if (row.reasons.length && (row.status === "failed" || row.status === "passed")) parts.push(row.reasons[0]!);
  return parts.join(" · ");
}

/** What the TUI's /delegate and /goal need; built here because the parsers live in the CLI. */
export interface DelegateLauncher {
  /** `/delegate <args>`: a run to attach, or a message (after --clean). Throws with usage on bad input. */
  delegate(line: string, session: { model: ModelInfo; mode: PermissionMode }): Promise<{ run: WorkflowRun; name: string } | { message: string }>;
  /** `/goal <condition> [--check cmd] [--max n]`. */
  goal(line: string, session: { model: ModelInfo; mode: PermissionMode }): Promise<{ run: WorkflowRun; name: string }>;
  /** The newest manager run's board, one line per task; undefined when there has been none. */
  lastBoard(): string[] | undefined;
}

export function delegateLauncher(ctx: WorkflowContext, opts: { dataDir: string; checks?: string[] }): DelegateLauncher {
  const start = async (name: string, inputs: Record<string, unknown>, session: { model: ModelInfo; mode: PermissionMode }, resumeRunId?: string) => {
    const def = await loadWorkflow(name, { cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted });
    const run = startWorkflow(def, workflowHost(ctx, session.model, session.mode), { inputs, ...(resumeRunId ? { resumeRunId } : {}) });
    return { run, name: def.name };
  };
  return {
    async delegate(line, session) {
      const req = parseDelegateLine(line, opts.checks ? { checks: opts.checks } : {});
      if (req.clean) {
        const done = await cleanWorktrees(ctx.cwd, opts.dataDir);
        return { message: `Removed ${done.worktrees.length} worktree(s) and ${done.branches.length} fry/* branch(es).` };
      }
      if (req.resume) {
        const row = ctx.base.log.findSession(req.resume);
        if (!row) throw new Error(`No run matches "${req.resume}".`);
        return start("manager", {}, session, row.id);
      }
      if (!req.manager) throw new Error(DELEGATE_USAGE);
      return start("manager", req.manager as unknown as Record<string, unknown>, session);
    },
    async goal(line, session) {
      return start("goal", parseGoalLine(line), session);
    },
    lastBoard() {
      const row = ctx.base.log.listSessions({ cwd: ctx.cwd, limit: 200 }).find((r) => r.model === "workflow:manager");
      if (!row) return undefined;
      return TaskBoard.fromLog(ctx.base.log, row.id).rows().map((r) => boardLine(r));
    },
  };
}
