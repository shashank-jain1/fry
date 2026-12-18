import { createInterface } from "node:readline/promises";
import {
  type AgentBackendHost,
  type AgentDefinition,
  type AnyTool,
  builtinTools,
  describeRun,
  type EventLog,
  findWorkflows,
  type LiveHost,
  GATE_TOOL,
  loadWorkflow,
  type ModelInfo,
  type PermissionMode,
  type Session,
  type SessionOptions,
  shortId,
  startWorkflow,
  type WorkflowHost,
  type WorkflowResult,
  type WorkflowRun,
} from "@fry/core";
import { MODEL_ALIASES } from "@fry/providers";
import type { WorkflowLauncher } from "@fry/tui";

export interface WorkflowContext {
  base: Omit<SessionOptions, "model">;
  cwd: string;
  configDir: string;
  trusted: boolean;
  agents: AgentDefinition[];
  tools?: AnyTool[];
  /** Fry's data folder: manager mode and `worktree: true` steps put worktrees under it. */
  dataDir?: string;
  /** External agents steps may name (`acp:<id>`), Phase 4 §8.1. */
  agentBackends?: AgentBackendHost;
  /** Resolves `role:`, `agent/` and alias refs (createModelResolver); provider + MODEL_ALIASES when absent. */
  resolveModel?: (ref: string) => ModelInfo | undefined;
  /** Fry Live for `live:` steps (Phase 8 §14.5): the terminal's live control. */
  live?: LiveHost;
}

/** A workflow host: agent steps get the session's provider, rules, hooks and tools. */
export function workflowHost(ctx: WorkflowContext, model: ModelInfo, mode: PermissionMode): WorkflowHost {
  const { log, cwd, tools, mode: _mode, subagent: _sub, ...base } = ctx.base;
  return {
    log,
    cwd,
    base,
    defaultModel: model,
    resolveModel: ctx.resolveModel ?? ((ref) => ctx.base.provider.resolveModel(MODEL_ALIASES[ref] ?? ref)),
    tools: tools ?? builtinTools({ agents: ctx.agents }),
    agents: ctx.agents,
    mode,
    ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}),
    ...(ctx.agentBackends ? { agentBackends: ctx.agentBackends } : {}),
    ...(ctx.live ? { live: ctx.live } : {}),
  };
}

/** Load a workflow by name, or the workflow of a run being resumed. */
async function resolveTarget(ctx: WorkflowContext, target: string, resume: boolean): Promise<{ def: Awaited<ReturnType<typeof loadWorkflow>>; runId?: string }> {
  const find = { cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted };
  if (!resume) return { def: await loadWorkflow(target, find) };
  const row = ctx.base.log.findSession(target);
  const run = row ? describeRun(ctx.base.log, row.id) : undefined;
  if (!row || !run) throw new Error(`No workflow run matches "${target}". \`fry workflow runs\` lists them.`);
  if (run.status === "done") throw new Error(`Run ${shortId(row.id)} already finished; start the workflow again instead.`);
  return { def: await loadWorkflow(run.source, find), runId: row.id };
}

/** The TUI's /workflow: runs use the session's current model and mode. */
export function workflowLauncher(ctx: WorkflowContext): WorkflowLauncher {
  return {
    list: () => findWorkflows({ cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted }).workflows,
    async start(target, inputs, { resume, session }) {
      const { def, runId } = await resolveTarget(ctx, target, resume);
      const run = startWorkflow(def, workflowHost(ctx, session.model, session.mode), { inputs, ...(runId ? { resumeRunId: runId } : {}) });
      return { run, name: def.name };
    },
  };
}

/** `fry workflow …` */
export async function workflowCommand(ctx: WorkflowContext, model: ModelInfo, mode: PermissionMode, args: string[], inputs: string[], print: (s: string) => void): Promise<number> {
  const [sub = "list", target, ...rest] = args;
  const log = ctx.base.log;
  if (sub === "list") {
    const listing = findWorkflows({ cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted });
    for (const w of listing.workflows) print(`${w.name.padEnd(24)} ${w.kind.padEnd(8)} ${w.description ?? ""}`);
    for (const s of listing.skipped) print(`skipped ${s.source}: ${s.reason}`);
    return 0;
  }
  if (sub === "runs") {
    const rows = log.listSessions({ cwd: ctx.cwd, limit: 200 }).filter((r) => r.model.startsWith("workflow:")).slice(0, 20);
    if (rows.length === 0) print("No workflow runs in this folder yet.");
    for (const r of rows) {
      const run = describeRun(log, r.id);
      print(`${shortId(r.id)}  ${(run?.status ?? "?").padEnd(8)} ${r.model.slice("workflow:".length).padEnd(24)} $${(run?.cost ?? 0).toFixed(4)}`);
    }
    return 0;
  }
  if (sub === "show") {
    const row = target ? log.findSession(target) : undefined;
    const run = row ? describeRun(log, row.id) : undefined;
    if (!run) return fail(print, `No workflow run matches "${target ?? ""}".`);
    print(`${run.name} · ${run.status} · $${run.cost.toFixed(4)} · ${shortId(run.runId)}`);
    for (const s of run.steps) print(`  ${glyph(s.status)} ${s.path}${s.model ? `  ${s.model}` : ""}${s.error ? `  ${s.error}` : ""}`);
    if (run.output !== undefined) print(`\n${typeof run.output === "string" ? run.output : JSON.stringify(run.output, null, 2)}`);
    return run.status === "done" ? 0 : 1;
  }
  if (sub !== "run" && sub !== "resume") return fail(print, `Unknown workflow command "${sub}". Use list, run, resume, runs or show.`);
  if (!target) return fail(print, `Usage: fry workflow ${sub} <${sub === "run" ? "name" : "run-id"}>`);
  const given: Record<string, unknown> = {};
  for (const pair of [...rest, ...inputs]) {
    const eq = pair.indexOf("=");
    if (eq <= 0) return fail(print, `Inputs are key=value; "${pair}" is not.`);
    given[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  let run: WorkflowRun;
  try {
    const { def, runId } = await resolveTarget(ctx, target, sub === "resume");
    run = startWorkflow(def, workflowHost(ctx, model, mode), { inputs: given, ...(runId ? { resumeRunId: runId } : {}) });
    process.stderr.write(`${runId ? "Resuming" : "Running"} ${def.name} (run ${shortId(run.id)})\n`);
  } catch (error) {
    return fail(print, error instanceof Error ? error.message : String(error));
  }
  const result = await drive(run);
  const output = typeof result.output === "string" ? result.output : result.output === undefined ? "" : JSON.stringify(result.output, null, 2);
  if (output) print(output);
  process.stderr.write(`Workflow ${result.status}${result.error && result.error !== result.status ? `: ${result.error}` : ""} · $${result.cost.toFixed(4)} · run ${shortId(run.id)}\n`);
  if (result.status === "stopped") process.stderr.write(`Resume with: fry workflow resume ${shortId(run.id)}\n`);
  return result.status === "done" ? 0 : 1;
}

/** Run to the end, printing steps to stderr. Approvals are asked on the terminal, or refused without one. */
export async function drive(run: WorkflowRun): Promise<WorkflowResult> {
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stderr }) : undefined;
  const onSigint = () => run.abort();
  process.once("SIGINT", onSigint);
  const queue: Promise<void>[] = [];
  const off = run.subscribe((e) => {
    if (e.type === "step" && e.status !== "running") process.stderr.write(`${glyph(e.status)} ${e.path}${e.model ? `  ${e.model}` : ""}${e.error ? `  ${e.error}` : ""}\n`);
    else if (e.type === "warning") process.stderr.write(`warning: ${e.text}\n`);
    else if (e.type === "permission.requested") {
      const r = e.request;
      if (!rl) {
        run.respond(r.callId, { decision: "deny", feedback: "No one is at the terminal to approve this." });
        return;
      }
      const question = r.tool === GATE_TOOL ? `${r.title} [y/N] ` : `[${e.path}] ${r.title}${r.detail ? `\n${r.detail}` : ""}\nAllow? [y/N] `;
      queue.push(
        rl.question(question).then((answer) => {
          run.respond(r.callId, { decision: /^y(es)?$/i.test(answer.trim()) ? "allow-once" : "deny" });
        }),
      );
    }
  });
  try {
    return await run.done;
  } finally {
    off();
    process.off("SIGINT", onSigint);
    rl?.close();
    void Promise.allSettled(queue);
  }
}

export function glyph(status: string): string {
  return status === "finished" ? "✓" : status === "failed" ? "✗" : status === "skipped" ? "⊘" : status === "reused" ? "↺" : "…";
}

function fail(print: (s: string) => void, text: string): number {
  print(text);
  return 1;
}

export type { Session };
