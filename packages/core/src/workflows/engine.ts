import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { AgentBackendHost, AgentSpec } from "../agents/types.js";
import type { LoggedEvent, LoggedEventData, PermissionRequest } from "../events.js";
import { agentModelRefs, BUILTIN_AGENTS } from "../extensions/agents.js";
import type { AgentDefinition } from "../extensions/types.js";
import { shortId } from "../ids.js";
import { FallbackProvider } from "../models/fallback.js";
import { agentModel } from "../models/resolve.js";
import type { EventLog } from "../log.js";
import { displayPath } from "../tools/files.js";
import { checkPermission, type PermissionInput, type PermissionMode, type PermissionRules, suggestRule } from "../permissions.js";
import { type ModelInfo, modelRef, type Usage } from "../provider.js";
import { type ApprovalResponse, narrowerMode, Session, type SessionOptions } from "../session.js";
import { Redactor } from "../tools/redact.js";
import { createToolState } from "../tools/registry.js";
import type { AnyTool, ToolSessionState } from "../tools/types.js";
import { coerceArgs, validateArgs } from "../tools/validate.js";
import { commitWorktree, createWorktree, removeWorktree, type Worktree, worktreeDiff } from "../worktree.js";
import { BUILTIN_WORKFLOWS } from "./builtin.js";
import { evaluate, render, renderDeep, type Scope, stringify, truthy } from "./expr.js";
import {
  type AgentFields,
  applyInputs,
  type GateStep,
  type InputDef,
  isAcpAgentName,
  parseWorkflow,
  type PromptStep,
  type RunStep,
  type StepDef,
  type StepKind,
  type WorkflowDef,
} from "./schema.js";

/**
 * The workflow engine (docs/phases/phase-3-extensibility.md §8). A run is a session in the
 * log whose model is `workflow:<name>`; every step is logged as `workflow.step` events under
 * a deterministic path, and agent steps are child sessions of the run. Resuming reads those
 * events back, reuses every finished step's output and runs the definition again from the
 * top, so expressions see the same values and control flow repeats exactly.
 */

/** What the engine needs from its caller (the CLI or the TUI). */
export interface WorkflowHost {
  log: EventLog;
  cwd: string;
  /** Options shared by every agent step's child session (provider, version, rules, spillRoot, …). */
  base: Omit<SessionOptions, "model" | "log" | "cwd" | "tools" | "mode" | "subagent">;
  /** The model of agent steps that name none. */
  defaultModel: ModelInfo;
  resolveModel(ref: string): ModelInfo | undefined;
  /** The base tool set: agent steps choose from it, and `run` steps call it. */
  tools: AnyTool[];
  /** Custom agents agent steps may name. */
  agents: AgentDefinition[];
  /** The widest permission mode any step may have. */
  mode: PermissionMode;
  /** Agent steps running at once; 4 by default. */
  maxParallel?: number;
  /** Fry's data folder; worktrees go under `<dataDir>/worktrees`. A temp folder when absent. */
  dataDir?: string;
  /**
   * External agents (Phase 4 §8.1). A step naming `acp:<id>`, or an id that is not a Fry agent
   * but is known here, runs as a child session whose model is `agent/<id>`.
   */
  agentBackends?: AgentBackendHost;
  /**
   * Fry Live for steps that ask for it (Phase 8 §14.5). Given the step's session and its apps,
   * adds the live tools; the returned function takes them away. Absent: live steps fail.
   */
  live?: LiveHost;
}

export interface LiveHost {
  start?(apps: string[] | "all", session: Session): Promise<() => Promise<void>>;
  /** Do one of the user's routines, without a model (Phase 15 §7). `ask`: before each risky step. */
  routine?(run: { name: string; values: Record<string, string>; ask(why: string): Promise<boolean>; signal?: AbortSignal }): Promise<{ ok: boolean; text: string }>;
}

/** A script workflow (§8.6), loaded by loadScriptWorkflow. */
export interface ScriptWorkflow {
  kind: "script";
  name: string;
  description?: string;
  /** Optional input declarations, checked like a YAML workflow's. */
  inputs?: Record<string, InputDef>;
  budget?: { usd: number };
  source: string;
  digest: string;
  run(wf: WorkflowApi): Promise<unknown>;
}

export type AgentStepFields = AgentFields & {
  prompt: string;
  /** Run in a fresh worktree (output gains branch and diff). */
  worktree?: boolean;
  /** Fry Live: the step's session may use these apps, after the user agrees (Phase 8 §14.5). */
  live?: { apps: string[] | "all" };
  /** The child session's working directory, e.g. a worktree the script manages itself. */
  cwd?: string;
};

/** What the log says about a finished step, for scripts (`wf.info`). */
export interface StepInfo {
  ok: boolean;
  model?: string;
  childId?: string;
  cost?: number;
}

/** A manager-mode task as the task board shows it (Phase 4 §7.4). */
export interface TaskInfo {
  /** The task's id within the run, e.g. "t1". */
  id: string;
  title: string;
  /** The agent working on it: "general", a custom agent or `acp:<id>`. */
  agent: string;
  status: "planning" | "working" | "verifying" | "passed" | "failed" | "merged";
  branch?: string;
  /** The step path of the current worker or reviewer, to match progress events. */
  stepPath?: string;
  /** Why it failed, or a note such as "merge declined". */
  reasons?: string[];
  attempt?: number;
}

export type GateFields =
  | { approval: string }
  | { run: string | { tool: string; args?: Record<string, unknown> } }
  | { review: AgentStepFields };

/**
 * What a script workflow's function receives. Every call takes a step id first: it is the
 * resume key and the logged step path, so it must be unique within a run.
 */
export interface WorkflowApi {
  readonly inputs: Record<string, unknown>;
  /** Run an agent; resolves to its final text, or the parsed JSON when `output` is set. Throws when the step fails. */
  agent(id: string, fields: AgentStepFields): Promise<unknown>;
  /** Run one tool; never throws for a tool error, which shows as `ok: false`. */
  tool(id: string, tool: string, args: Record<string, unknown>): Promise<{ output: string; ok: boolean }>;
  /** Approval, command or reviewer gate; resolves to whether it passed. */
  gate(id: string, fields: GateFields): Promise<boolean>;
  /** Run functions at once; agent steps still respect the host's maxParallel. */
  parallel<T>(fns: (() => Promise<T>)[]): Promise<T[]>;
  /** The run's id (its session id in the log). */
  readonly runId: string;
  /** The widest permission mode of the run. */
  readonly mode: PermissionMode;
  /** The working directory of the run. */
  readonly cwd: string;
  /** The host's data folder, for worktrees. */
  readonly dataDir: string;
  /**
   * Run a function once: its result (JSON) is logged as the step's output and reused on
   * resume, so side effects such as creating a worktree happen once. Throws when it throws.
   */
  step<T>(id: string, fn: () => Promise<T>): Promise<T>;
  /** Run one tool in another folder (a worktree); permission checks use that folder as the root. */
  toolIn(id: string, cwd: string, tool: string, args: Record<string, unknown>): Promise<{ output: string; ok: boolean }>;
  /** The model, child session and cost of a finished agent step. */
  info(id: string): StepInfo | undefined;
  /** Append a Phase 4 event to the run's log: worktree.*, task.* or a notice. */
  record(event: Extract<LoggedEventData, { type: "worktree.created" | "worktree.removed" | "task.verified" | "task.merged" | "notice" }>): void;
  /** Tell viewers about a task's state (the task board). */
  task(info: TaskInfo): void;
  /** Show a warning to viewers. */
  warn(text: string): void;
}

export interface StartOptions {
  inputs: Record<string, unknown>;
  /** Continue this run instead of starting a new one. */
  resumeRunId?: string;
  signal?: AbortSignal;
  /** Replaces the definition's run budget, e.g. to resume a run stopped by its budget. */
  budget?: { usd: number };
}

export type WorkflowStepStatus = "started" | "running" | "finished" | "failed" | "skipped" | "reused";

export type WorkflowEvent =
  | { type: "run.started"; runId: string; name: string; resumed: boolean }
  | {
      type: "step";
      runId: string;
      path: string;
      kind: StepKind;
      status: WorkflowStepStatus;
      model?: string;
      childId?: string;
      usage?: Usage;
      cost?: number;
      error?: string;
      /** The start of the output, for a step list. */
      preview?: string;
    }
  /** A tool an agent step started, as one short line. */
  | { type: "progress"; runId: string; path: string; text: string }
  /** A tool call, a step's child session or an approval gate waits for the user. Answer with run.respond. */
  | { type: "permission.requested"; runId: string; path: string; request: PermissionRequest }
  | { type: "permission.resolved"; runId: string; callId: string }
  | { type: "warning"; runId: string; text: string }
  /** A manager-mode task changed state (wf.task). */
  | { type: "task"; runId: string; task: TaskInfo }
  | { type: "run.finished"; runId: string; result: WorkflowResult };

export interface WorkflowResult {
  runId: string;
  status: "done" | "failed" | "stopped";
  output: unknown;
  error?: string;
  /** USD spent by agent steps in this invocation (a resumed run counts only what it ran). */
  cost: number;
}

export interface WorkflowRun {
  id: string;
  subscribe(listener: (e: WorkflowEvent) => void): () => void;
  /** Answer a permission request (tool calls, child sessions, approval gates). For gates, allow passes and deny fails. */
  respond(callId: string, response: ApprovalResponse): void;
  pendingApprovals(): PermissionRequest[];
  /** Stop the run; it finishes as "stopped" and can be resumed. */
  abort(): void;
  done: Promise<WorkflowResult>;
}

/** The tool name of approval-gate requests, so an approval panel can word them as questions. */
export const GATE_TOOL = "workflow-gate";

const MAX_DEPTH = 8;

/** The run was stopped (abort, signal or budget); it can be resumed. */
class Stopped extends Error {
  constructor() {
    super("stopped");
    this.name = "Stopped";
  }
}

interface Extras {
  childId?: string;
  model?: string;
  usage?: Usage;
}

/** A step failed. `origin` is the path of the step where it started. */
export class StepFailure extends Error {
  constructor(
    readonly origin: string,
    readonly reason: string,
    readonly output?: unknown,
    public extras: Extras = {},
  ) {
    super(`${origin}: ${reason}`);
    this.name = "StepFailure";
  }
}

interface StepResult {
  output: unknown;
  ok: boolean;
  skipped?: boolean;
  extras?: Extras;
}

interface BodyResult {
  output: unknown;
  ok: boolean;
  extras?: Extras;
}

interface Ctx {
  inputs: Record<string, unknown>;
  /** Step results by id, outermost level first; inner levels shadow outer ones. */
  levels: Map<string, StepResult>[];
  /** The foreach `as` name and `loop`. */
  vars: Scope;
  /** The workflow file, for nested workflow paths. */
  source: string;
  /** Failures are recorded instead of thrown: direct children of a loop with `until`. */
  soft: boolean;
  depth: number;
  /** Script steps: prompts and arguments are used as written, never rendered. */
  literal: boolean;
}

/** Start a workflow run, or resume one. Input and resume errors throw before anything is logged. */
export function startWorkflow(def: WorkflowDef | ScriptWorkflow, host: WorkflowHost, opts: StartOptions): WorkflowRun {
  const runner = new Runner(def, host, opts);
  return runner.handle;
}

class Slots {
  private waiting: (() => void)[] = [];
  constructor(private free: number) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw new Stopped();
    if (this.free > 0) this.free--;
    else {
      await new Promise<void>((resolveWait, reject) => {
        const entry = () => {
          signal.removeEventListener("abort", onAbort);
          resolveWait();
        };
        const onAbort = () => {
          this.waiting = this.waiting.filter((w) => w !== entry);
          reject(new Stopped());
        };
        this.waiting.push(entry);
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.free++;
    };
  }
}

class Runner {
  readonly id: string;
  readonly handle: WorkflowRun;
  private readonly listeners = new Set<(e: WorkflowEvent) => void>();
  private readonly controller = new AbortController();
  private readonly reuse = new Map<string, StepResult>();
  private readonly warnings: string[] = [];
  private readonly inputs: Record<string, unknown>;
  private readonly resumed: boolean;
  private readonly budgetUsd: number | undefined;
  private readonly slots: Slots;
  private readonly state: ToolSessionState;
  private readonly redactor: Redactor;
  private readonly approvals = new Map<string, { request: PermissionRequest; resolve: (r: ApprovalResponse) => void }>();
  private readonly childApprovals = new Map<string, { child: Session; request: PermissionRequest }>();
  private readonly runRules: string[] = [];
  private readonly live = new Map<Session, number>();
  private readonly states = new Map<string, ToolSessionState>();
  private readonly infos = new Map<string, StepInfo>();
  private spent = 0;
  private budgetHit = false;
  private approvalSeq = 0;
  private resolveDone!: (r: WorkflowResult) => void;

  constructor(
    private readonly def: WorkflowDef | ScriptWorkflow,
    private readonly host: WorkflowHost,
    private readonly opts: StartOptions,
  ) {
    const { log } = host;
    if (opts.resumeRunId) {
      const row = log.getSession(opts.resumeRunId) ?? log.findSession(opts.resumeRunId);
      if (!row) throw new Error(`No workflow run ${opts.resumeRunId}`);
      const events = log.events(row.id);
      const started = events.find((e) => e.type === "workflow.started");
      if (started?.type !== "workflow.started") throw new Error(`Session ${row.id} is not a workflow run.`);
      if (started.name !== def.name) throw new Error(`Run ${row.id} is of workflow "${started.name}", not "${def.name}".`);
      const finished = events.findLast((e) => e.type === "workflow.finished");
      if (finished?.type === "workflow.finished" && finished.status === "done") throw new Error(`Run ${row.id} already finished; there is nothing to resume.`);
      if (started.digest !== def.digest) this.warnings.push(`${def.source} changed since run ${row.id} began; resuming by step path.`);
      for (const [path, result] of reusableSteps(events)) this.reuse.set(path, result);
      this.id = row.id;
      this.inputs = started.inputs;
      this.resumed = true;
    } else {
      const declared = def.kind === "yaml" ? def.inputs : def.inputs;
      this.inputs = declared ? applyInputs({ inputs: declared, source: def.source }, opts.inputs) : { ...opts.inputs };
      this.id = log.createSession({ cwd: host.cwd, model: `workflow:${def.name}` });
      log.append(this.id, { type: "workflow.started", name: def.name, source: def.source, digest: def.digest, inputs: this.inputs });
      log.setTitle(this.id, `workflow ${def.name}`);
      this.resumed = false;
    }
    this.budgetUsd = opts.budget?.usd ?? def.budget?.usd;
    this.slots = new Slots(Math.max(1, host.maxParallel ?? 4));
    this.state = createToolState(host.cwd, join(host.base.spillRoot ?? join(tmpdir(), "fry-spill"), this.id));
    this.redactor = host.base.redactor ?? new Redactor();
    const done = new Promise<WorkflowResult>((r) => {
      this.resolveDone = r;
    });
    const onSignal = () => this.abort();
    if (opts.signal?.aborted) this.controller.abort();
    else opts.signal?.addEventListener("abort", onSignal, { once: true });
    this.handle = {
      id: this.id,
      subscribe: (listener) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      respond: (callId, response) => this.respond(callId, response),
      pendingApprovals: () => [...[...this.approvals.values()].map((a) => a.request), ...[...this.childApprovals.values()].map((a) => a.request)],
      abort: () => this.abort(),
      done: done.finally(() => opts.signal?.removeEventListener("abort", onSignal)),
    };
    // Start after the caller has had a chance to subscribe.
    queueMicrotask(() => void this.execute());
  }

  private get signal(): AbortSignal {
    return this.controller.signal;
  }

  private abort(): void {
    if (!this.controller.signal.aborted) this.controller.abort();
  }

  private emit(event: WorkflowEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken viewer must not break the run.
      }
    }
  }

  private rules(): PermissionRules {
    const base = this.host.base.rules;
    return { ...base, allow: [...(base?.allow ?? []), ...this.runRules] };
  }

  // ── run ────────────────────────────────────────────────────────

  private async execute(): Promise<void> {
    this.emit({ type: "run.started", runId: this.id, name: this.def.name, resumed: this.resumed });
    for (const text of this.warnings) this.emit({ type: "warning", runId: this.id, text });
    let result: WorkflowResult;
    try {
      if (this.signal.aborted) throw new Stopped();
      const output = this.def.kind === "yaml" ? await this.runWorkflow(this.def, this.inputs, "", 0) : await this.runScript(this.def);
      if (this.signal.aborted) throw new Stopped();
      result = { runId: this.id, status: "done", output, cost: this.spent };
    } catch (error) {
      if (this.signal.aborted || error instanceof Stopped) result = { runId: this.id, status: "stopped", output: undefined, error: this.budgetHit ? "budget" : "stopped", cost: this.spent };
      else result = { runId: this.id, status: "failed", output: undefined, error: errorText(error), cost: this.spent };
    }
    for (const [callId, entry] of this.approvals) {
      this.approvals.delete(callId);
      entry.resolve({ decision: "deny" });
    }
    this.host.log.append(this.id, {
      type: "workflow.finished",
      status: result.status,
      ...(result.output !== undefined ? { output: result.output } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    this.emit({ type: "run.finished", runId: this.id, result });
    this.resolveDone(result);
  }

  private async runWorkflow(def: WorkflowDef, inputs: Record<string, unknown>, prefix: string, depth: number): Promise<unknown> {
    const level = new Map<string, StepResult>();
    const ctx: Ctx = { inputs, levels: [level], vars: {}, source: def.source, soft: false, depth, literal: false };
    let last: unknown;
    for (const step of def.steps) {
      const r = await this.runStep(step, ctx, `${prefix}${step.id}`);
      level.set(step.id, r);
      if (!r.skipped) last = r.output;
    }
    return def.output !== undefined ? renderDeep(def.output, this.scope(ctx)) : last;
  }

  private scope(ctx: Ctx): Scope {
    const steps: Record<string, { output: unknown; ok: boolean }> = {};
    for (const level of ctx.levels) for (const [id, r] of level) steps[id] = { output: r.output, ok: r.ok };
    return { ...ctx.vars, inputs: ctx.inputs, steps };
  }

  private condition(cond: string | boolean, ctx: Ctx): boolean {
    if (typeof cond === "boolean") return cond;
    const scope = this.scope(ctx);
    return truthy(cond.includes("{{") ? render(cond, scope) : evaluate(cond, scope));
  }

  private text(template: string, ctx: Ctx): string {
    if (ctx.literal) return template;
    return stringify(render(template, this.scope(ctx)));
  }

  /** Run one step with its logging, reuse on resume, `if` and failure rules. */
  private async runStep(step: StepDef, ctx: Ctx, path: string): Promise<StepResult> {
    if (this.signal.aborted) throw new Stopped();
    const reused = this.reuse.get(path);
    if (reused) {
      this.emit({ type: "step", runId: this.id, path, kind: step.kind, status: "reused", ...(reused.skipped ? {} : { preview: preview(reused.output) }) });
      this.noteInfo(path, reused.ok, reused.extras);
      return reused;
    }
    const { log } = this.host;
    try {
      if (step.if !== undefined && !this.condition(step.if, ctx)) {
        log.append(this.id, { type: "workflow.step", path, status: "skipped", ok: false });
        this.emit({ type: "step", runId: this.id, path, kind: step.kind, status: "skipped" });
        return { output: undefined, ok: false, skipped: true };
      }
    } catch (error) {
      return this.failed(step, ctx, path, error);
    }
    log.append(this.id, { type: "workflow.step", path, status: "started" });
    this.emit({ type: "step", runId: this.id, path, kind: step.kind, status: "started" });
    let body: BodyResult;
    try {
      body = await this.body(step, ctx, path);
    } catch (error) {
      return this.failed(step, ctx, path, error);
    }
    const x = body.extras ?? {};
    log.append(this.id, {
      type: "workflow.step",
      path,
      status: "finished",
      ...(body.output !== undefined ? { output: body.output } : {}),
      ok: body.ok,
      ...(x.childId ? { childId: x.childId } : {}),
      ...(x.model ? { model: x.model } : {}),
      ...(x.usage ? { usage: x.usage } : {}),
    });
    this.emit({
      type: "step",
      runId: this.id,
      path,
      kind: step.kind,
      status: "finished",
      ...(x.model ? { model: x.model } : {}),
      ...(x.childId ? { childId: x.childId } : {}),
      ...(x.usage ? { usage: x.usage, cost: x.usage.cost } : {}),
      preview: preview(body.output),
    });
    this.noteInfo(path, body.ok, x);
    return { output: body.output, ok: body.ok };
  }

  private noteInfo(path: string, ok: boolean, x: Extras | undefined): void {
    this.infos.set(path, { ok, ...(x?.model ? { model: x.model } : {}), ...(x?.childId ? { childId: x.childId } : {}), ...(x?.usage ? { cost: x.usage.cost } : {}) });
  }

  private failed(step: StepDef, ctx: Ctx, path: string, error: unknown): StepResult {
    if (error instanceof Stopped || this.signal.aborted) throw new Stopped();
    const failure = error instanceof StepFailure ? error : new StepFailure(path, errorText(error));
    // A leaf logs its own reason; a parent says which child failed.
    const message = failure.origin === path ? failure.reason : failure.message;
    const x = failure.extras;
    this.host.log.append(this.id, {
      type: "workflow.step",
      path,
      status: "failed",
      ok: false,
      ...(failure.output !== undefined && failure.origin === path ? { output: failure.output } : {}),
      error: message,
      ...(x.childId ? { childId: x.childId } : {}),
      ...(x.model ? { model: x.model } : {}),
      ...(x.usage ? { usage: x.usage } : {}),
    });
    this.emit({
      type: "step",
      runId: this.id,
      path,
      kind: step.kind,
      status: "failed",
      error: message,
      ...(x.model ? { model: x.model } : {}),
      ...(x.childId ? { childId: x.childId } : {}),
      ...(x.usage ? { usage: x.usage, cost: x.usage.cost } : {}),
    });
    this.noteInfo(path, false, x);
    if (step.continueOnError || ctx.soft) return { output: failure.origin === path ? failure.output : undefined, ok: false };
    throw failure;
  }

  private async body(step: StepDef, ctx: Ctx, path: string): Promise<BodyResult> {
    const child = (extra: Partial<Ctx> = {}): Ctx => ({ ...ctx, soft: false, ...extra });
    switch (step.kind) {
      case "prompt":
        return this.agentStep(path, this.withModel(step, ctx), this.text(step.prompt, ctx));
      case "run": {
        if (step.fn) return { output: await step.fn(), ok: true };
        const out = await this.callTool(path, step.tool, ctx.literal ? step.args : renderDeep(step.args, this.scope(ctx)), step.cwd);
        if (out.isError) throw new StepFailure(path, `${step.tool} returned an error: ${firstLine(out.content)}`, out.content);
        return { output: out.content, ok: true };
      }
      case "routine":
        return this.routineStep(path, step.routine, renderDeep(step.values, this.scope(ctx)) as Record<string, unknown>);
      case "parallel": {
        const settled = await Promise.all(step.steps.map((s) => this.runStep(s, child(), `${path}.${s.id}`).then((r) => ({ r }), (e: unknown) => ({ e }))));
        const results = this.settle(settled);
        const output = Object.fromEntries(step.steps.map((s, i) => [s.id, results[i]!.output]));
        return { output, ok: allOk(results) };
      }
      case "foreach": {
        const items = Array.isArray(step.items) ? step.items : render(step.items, this.scope(ctx));
        if (!Array.isArray(items)) throw new StepFailure(path, `foreach needs a list, but got ${items === undefined ? "nothing" : typeof items === "object" ? "an object" : JSON.stringify(items)}`);
        const one = (item: unknown, i: number) => this.runStep(step.step, child({ levels: [...ctx.levels, new Map()], vars: { ...ctx.vars, [step.as]: item } }), `${path}[${i}]`);
        let results: StepResult[];
        if (step.sequential) {
          results = [];
          for (const [i, item] of items.entries()) results.push(await one(item, i));
        } else {
          results = this.settle(await Promise.all(items.map((item, i) => one(item, i).then((r) => ({ r }), (e: unknown) => ({ e })))));
        }
        return { output: results.map((r) => r.output), ok: allOk(results) };
      }
      case "loop": {
        let prev = new Map<string, StepResult>();
        let last: Ctx = ctx;
        // A shorthand's loop picks its output with `result`, rendered in the last iteration's scope.
        const outputOf = (level: Map<string, StepResult>) => (step.result !== undefined ? renderDeep(step.result, this.scope(last)) : outputsOf(step.steps, level));
        for (let i = 0; i < step.max; i++) {
          // Each iteration starts from the previous one's results, so steps.* is always the latest.
          const level = new Map(prev);
          const ictx: Ctx = { ...ctx, soft: step.until !== undefined, levels: [...ctx.levels, level], vars: { ...ctx.vars, loop: { index: i } } };
          last = ictx;
          for (const s of step.steps) level.set(s.id, await this.runStep(s, ictx, `${path}[${i}].${s.id}`));
          prev = level;
          if (step.until !== undefined && this.condition(step.until, ictx)) return { output: outputOf(level), ok: true };
        }
        const output = outputOf(prev);
        if (step.until !== undefined) throw new StepFailure(path, `"until" was still false after ${step.max} iteration${step.max === 1 ? "" : "s"}`, output);
        return { output, ok: allOk(step.steps.map((s) => prev.get(s.id)!)) };
      }
      case "gate":
        return this.gateStep(path, step, ctx);
      case "workflow": {
        if (ctx.depth >= MAX_DEPTH) throw new StepFailure(path, `workflows nest more than ${MAX_DEPTH} deep`);
        const nested = this.loadNested(step.file, ctx.source);
        const given = renderDeep(step.inputs, this.scope(ctx)) as Record<string, unknown>;
        const inputs = applyInputs(nested, given);
        const output = await this.runWorkflow(nested, inputs, `${path}.`, ctx.depth + 1);
        return { output, ok: true };
      }
    }
  }

  /** A step's model field with templates rendered (`model: "{{ item }}"` in a foreach). */
  private withModel<T extends AgentFields>(f: T, ctx: Ctx): T {
    const refs = f.model === undefined ? [] : Array.isArray(f.model) ? f.model : [f.model];
    if (ctx.literal || !refs.some((r) => r.includes("{{"))) return f;
    const out = refs.flatMap((r) => {
      if (!r.includes("{{")) return [r];
      const v = render(r, this.scope(ctx));
      return Array.isArray(v) ? v.map((x) => stringify(x)) : [stringify(v)];
    });
    const model = out.filter((r) => r.trim());
    return { ...f, model: model.length === 0 ? undefined : model.length === 1 ? model[0] : model };
  }

  /** Results of steps run at once: a stop wins, then the first failure. */
  private settle(settled: ({ r: StepResult } | { e: unknown })[]): StepResult[] {
    if (this.signal.aborted || settled.some((s) => "e" in s && s.e instanceof Stopped)) throw new Stopped();
    const failure = settled.find((s): s is { e: unknown } => "e" in s);
    if (failure) throw failure.e;
    return settled.map((s) => (s as { r: StepResult }).r);
  }

  private loadNested(file: string, from: string): WorkflowDef {
    const name = file.startsWith("builtin:") ? file.slice(8) : file;
    const builtin = BUILTIN_WORKFLOWS[name];
    if (builtin !== undefined && !/[\\/]|\.ya?ml$/.test(name)) return parseWorkflow(builtin, `builtin:${name}`);
    const base = from.startsWith("builtin:") || from.startsWith("script:") ? this.host.cwd : dirname(from);
    const path = resolve(base, file);
    if (path.endsWith(".mjs")) throw new Error("A script workflow cannot be nested in a YAML workflow.");
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new Error(`Cannot read workflow file ${path}`);
    }
    return parseWorkflow(text, path);
  }

  // ── gates ──────────────────────────────────────────────────────

  private async gateStep(path: string, step: GateStep, ctx: Ctx): Promise<BodyResult> {
    const gate = step.gate;
    if (gate.type === "approval") {
      const text = this.text(gate.text, ctx);
      const answer = await this.approve(path, { tool: GATE_TOOL, title: text, suggestedRule: GATE_TOOL });
      if (answer.decision === "deny") throw new StepFailure(path, answer.feedback ? `not approved: ${answer.feedback}` : "not approved", false);
      return { output: true, ok: true };
    }
    if (gate.type === "run") {
      const out = await this.callTool(path, gate.tool, ctx.literal ? gate.args : renderDeep(gate.args, this.scope(ctx)));
      if (out.isError) throw new StepFailure(path, `the check failed: ${firstLine(out.content)}`, out.content);
      return { output: out.content, ok: true };
    }
    const { type: _t, prompt, ...fields } = gate;
    const review = await this.agentStep(path, this.withModel({ agent: "explore", ...fields }, ctx), this.text(prompt, ctx));
    const text = stringify(review.output);
    // The last verdict counts, so a reviewer quoting the instructions does not pass by accident.
    const verdict = [...text.matchAll(/VERDICT:\s*\**\s*([A-Za-z]+)/gi)].at(-1)?.[1]?.toLowerCase();
    if (verdict !== "approve") throw new StepFailure(path, verdict ? `the reviewer said VERDICT: ${verdict}` : "the reviewer gave no VERDICT: approve", text, review.extras);
    return review;
  }

  // ── approvals ──────────────────────────────────────────────────

  private approve(path: string, req: Omit<PermissionRequest, "callId">): Promise<ApprovalResponse> {
    const callId = `wf-${this.id}-${++this.approvalSeq}`;
    const request: PermissionRequest = { callId, ...req };
    return new Promise<ApprovalResponse>((resolveAnswer, reject) => {
      if (this.signal.aborted) return reject(new Stopped());
      const onAbort = () => {
        if (!this.approvals.delete(callId)) return;
        this.emit({ type: "permission.resolved", runId: this.id, callId });
        reject(new Stopped());
      };
      this.approvals.set(callId, {
        request,
        resolve: (answer) => {
          this.signal.removeEventListener("abort", onAbort);
          if (this.signal.aborted) reject(new Stopped());
          else resolveAnswer(answer);
        },
      });
      this.signal.addEventListener("abort", onAbort, { once: true });
      this.emit({ type: "permission.requested", runId: this.id, path, request });
    });
  }

  private respond(callId: string, response: ApprovalResponse): void {
    const child = this.childApprovals.get(callId);
    if (child) {
      if (response.decision === "allow-session" && !this.runRules.includes(child.request.suggestedRule)) this.runRules.push(child.request.suggestedRule);
      child.child.respond(callId, response);
      return;
    }
    const own = this.approvals.get(callId);
    if (!own) return;
    this.approvals.delete(callId);
    if (response.decision === "allow-session" && own.request.tool !== GATE_TOOL && !this.runRules.includes(own.request.suggestedRule)) {
      this.runRules.push(own.request.suggestedRule);
    }
    this.emit({ type: "permission.resolved", runId: this.id, callId });
    own.resolve(response);
  }

  // ── tool steps ─────────────────────────────────────────────────

  /** Tool state for a folder other than the run's (a worktree): its own shell directory and files. */
  private stateFor(cwd: string | undefined): ToolSessionState {
    if (!cwd || resolve(cwd) === resolve(this.host.cwd)) return this.state;
    const key = resolve(cwd);
    let state = this.states.get(key);
    if (!state) {
      state = createToolState(key, join(this.host.base.spillRoot ?? join(tmpdir(), "fry-spill"), this.id));
      this.states.set(key, state);
    }
    return state;
  }

  private async callTool(path: string, name: string, rawArgs: unknown, cwd?: string): Promise<{ content: string; isError: boolean }> {
    const state = this.stateFor(cwd);
    const tool = this.host.tools.find((t) => t.name === name);
    if (!tool) throw new StepFailure(path, `there is no tool called "${name}" (available: ${this.host.tools.map((t) => t.name).join(", ")})`);
    if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) throw new StepFailure(path, `the arguments for ${name} must be an object`);
    const args = coerceArgs(tool.parameters, rawArgs as Record<string, unknown>);
    const problem = validateArgs(tool.parameters, args);
    if (problem) throw new StepFailure(path, `invalid arguments for ${name}: ${problem}`);
    let action: ReturnType<AnyTool["describe"]>;
    try {
      action = tool.describe(args, state);
    } catch (error) {
      throw new StepFailure(path, errorText(error));
    }
    const input: PermissionInput = {
      tool: tool.name,
      kind: tool.kind,
      subject: action.subject,
      paths: action.paths,
      root: state.root,
      ...(action.escapesSandbox ? { escapesSandbox: true } : {}),
    };
    const verdict = checkPermission(input, this.host.mode, this.rules());
    if (verdict.decision === "deny") throw new StepFailure(path, verdict.reason ?? "this call is not allowed");
    if (verdict.decision === "ask") {
      let detail: string | undefined;
      try {
        detail = await tool.preview?.(args, state);
      } catch {
        detail = undefined;
      }
      const answer = await this.approve(path, {
        tool: tool.name,
        title: `[${path}] ${action.title}${state === this.state ? "" : ` (in ${state.root})`}`,
        ...(detail ? { detail } : {}),
        suggestedRule: suggestRule(tool.name, tool.kind, action.subject, action.paths.map((p) => displayPath(input.root, p))),
      });
      if (answer.decision === "deny") throw new StepFailure(path, answer.feedback ? `the user declined: ${answer.feedback}` : "the user declined this call");
    }
    if (this.signal.aborted) throw new Stopped();
    let content: string;
    let isError: boolean;
    try {
      const out = await tool.execute(args, {
        state,
        callId: `${this.id}:${path}`,
        signal: this.signal,
        progress: (text) => {
          const line = text.trim().split("\n").at(-1);
          if (line) this.emit({ type: "progress", runId: this.id, path, text: line.slice(0, 120) });
        },
      });
      content = out.content;
      isError = out.isError ?? false;
    } catch (error) {
      content = errorText(error);
      isError = true;
    }
    if (this.signal.aborted) throw new Stopped();
    return { content: this.redactor.redact(content), isError };
  }

  // ── agent steps ────────────────────────────────────────────────

  private selectTools(path: string, names: string[] | undefined, explicit: boolean): AnyTool[] {
    const all = this.host.tools;
    if (!names) return all.filter((t) => t.name !== "task");
    if (explicit) {
      const unknown = names.filter((n) => !all.some((t) => t.name === n));
      if (unknown.length > 0) throw new StepFailure(path, `unknown tool${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")} (available: ${all.map((t) => t.name).join(", ")})`);
    }
    return all.filter((t) => names.includes(t.name) && (t.name !== "task" || explicit));
  }

  private checkBudget(): void {
    if (this.budgetUsd === undefined) return;
    let total = this.spent;
    for (const cost of this.live.values()) total += cost;
    if (total >= this.budgetUsd) {
      this.budgetHit = true;
      this.abort();
    }
  }

  /** Who runs an agent step: a Fry agent (built-in or custom) or an external agent backend. */
  private agentTarget(path: string, name: string): { kind: "fry"; custom?: AgentDefinition } | { kind: "external"; spec: AgentSpec } {
    const host = this.host;
    if (isAcpAgentName(name)) {
      const id = name.slice(4);
      if (!host.agentBackends) throw new StepFailure(path, `"${name}" names an external agent, but agent backends are not available here`);
      const spec = host.agentBackends.get(id);
      if (!spec) throw new StepFailure(path, `there is no external agent "${id}" (known: ${host.agentBackends.list().map((a) => a.id).join(", ") || "none"})`);
      return { kind: "external", spec };
    }
    if (name === "explore" || name === "general") return { kind: "fry" };
    const custom = host.agents.find((a) => a.name === name) ?? BUILTIN_AGENTS.find((a) => a.name === name);
    if (custom) return { kind: "fry", custom };
    const spec = host.agentBackends?.get(name);
    if (spec) return { kind: "external", spec };
    const fry = ["explore", "general", ...new Set([...host.agents, ...BUILTIN_AGENTS].map((a) => a.name))];
    const external = host.agentBackends?.list().map((a) => a.id) ?? [];
    throw new StepFailure(path, `there is no agent called "${name}" (available: ${[...fry, ...external.map((id) => `acp:${id}`)].join(", ")})`);
  }

  /**
   * Resolve a step's model references into a fallback chain. An unset role is skipped, and a
   * chain that resolves to nothing falls back to the run's default model (Phase 4 §4).
   * Unknown names are an error only when the step named them itself.
   */
  private resolveChain(path: string, refs: string[], explicit: boolean): ModelInfo[] {
    const out: ModelInfo[] = [];
    for (const ref of refs) {
      const found = this.host.resolveModel(ref);
      if (found) {
        if (!out.some((m) => modelRef(m) === modelRef(found))) out.push(found);
      } else if (explicit && !ref.trim().startsWith("role:")) {
        throw new StepFailure(path, `unknown model "${ref}"`);
      }
    }
    return out.length > 0 ? out : [this.host.defaultModel];
  }

  private async routineStep(path: string, name: string, given: Record<string, unknown>): Promise<BodyResult> {
    const run = this.host.live?.routine;
    if (!run) throw new StepFailure(path, "routines are not available here: run the workflow from Fry's terminal (/workflow), or on a schedule");
    const values = Object.fromEntries(Object.entries(given).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
    const told = Object.entries(values).map(([k, v]) => `${k}: ${v}`).join(", ");
    // A workflow file cannot give itself the screen, not even for something the user saved.
    const start = await this.approve(path, { tool: GATE_TOOL, title: `Do your routine ${name} on the screen${told ? ` (${told})` : ""}?`, suggestedRule: GATE_TOOL, gate: "live control" });
    if (start.decision === "deny") throw new StepFailure(path, start.feedback ? `the routine was not allowed: ${start.feedback}` : "the routine was not allowed");
    const out = await run({ name, values, ask: async (why) => (await this.approve(path, { tool: GATE_TOOL, title: `${name}: ${why}`, suggestedRule: GATE_TOOL, gate: "a step of your routine" })).decision !== "deny", signal: this.controller.signal });
    if (!out.ok) throw new StepFailure(path, out.text);
    return { output: out.text, ok: true };
  }

  private async agentStep(path: string, f: AgentFields & { worktree?: boolean; cwd?: string; live?: { apps: string[] | "all" } }, prompt: string): Promise<BodyResult> {
    const host = this.host;
    if (f.live) {
      if (!host.live?.start) throw new StepFailure(path, "live control is not available here: run the workflow from Fry's terminal (/workflow) or the GUI");
      // A workflow file cannot give itself the screen: the user agrees each time, as at a gate.
      const apps = f.live.apps === "all" ? "all apps" : f.live.apps.join(", ");
      const answer = await this.approve(path, { tool: GATE_TOOL, title: `Let step ${path} see and use ${apps} on the screen?`, suggestedRule: GATE_TOOL, gate: "live control" });
      if (answer.decision === "deny") throw new StepFailure(path, answer.feedback ? `live control not allowed: ${answer.feedback}` : "live control not allowed");
    }
    const agentName = f.agent ?? "general";
    const target = this.agentTarget(path, agentName);
    const custom = target.kind === "fry" ? target.custom : undefined;
    let models: ModelInfo[];
    let tools: AnyTool[];
    if (target.kind === "external") {
      if (f.tools !== undefined) throw new StepFailure(path, `tools: does not apply to the external agent "${target.spec.id}", which uses its own tools`);
      if (f.model !== undefined) throw new StepFailure(path, `model: does not apply to the external agent "${target.spec.id}", which uses its own model`);
      models = [agentModel(target.spec)];
      tools = [];
    } else {
      const refs = f.model !== undefined ? (Array.isArray(f.model) ? f.model : [f.model]) : custom ? agentModelRefs(custom) : [];
      models = this.resolveChain(path, refs, f.model !== undefined);
      tools = this.selectTools(path, f.tools ?? custom?.tools, f.tools !== undefined);
    }
    const model = models[0]!;
    const mode = narrowerMode(f.mode ?? custom?.mode ?? (agentName === "explore" ? "plan" : host.mode), host.mode);
    this.checkBudget();
    if (this.signal.aborted) throw new Stopped();
    const remaining = this.budgetUsd !== undefined ? Math.max(this.budgetUsd - this.spent, 0) : undefined;
    const usd = remaining !== undefined && f.budget ? Math.min(remaining, f.budget.usd) : (remaining ?? f.budget?.usd);

    const release = await this.slots.acquire(this.signal);
    let wt: Worktree | undefined;
    if (f.worktree) {
      try {
        wt = await createWorktree({ cwd: host.cwd, dataDir: this.dataDir, run: shortId(this.id), task: path });
      } catch (error) {
        release();
        throw new StepFailure(path, `could not create a worktree: ${errorText(error)}`);
      }
      host.log.append(this.id, { type: "worktree.created", path: wt.path, branch: wt.branch, task: path });
    }
    const { budget: _b, agents: _a, checkpoints: _c, systemPromptAppend: _s, rules: _r, ...base } = host.base;
    // A model list is this step's fallback chain: the step's provider tries the next model
    // when a request fails before any output, and the session logs model.fallback.
    const byRef = new Map(models.map((m) => [modelRef(m), m]));
    const provider =
      models.length > 1
        ? new FallbackProvider(base.provider, { chains: { [modelRef(model)]: models.slice(1).map(modelRef) }, resolve: (ref) => byRef.get(ref) ?? host.resolveModel(ref) })
        : base.provider;
    // Session runs agent-backend turns through `agentBackends` (Phase 4 §5.3); the field is
    // passed loosely so this compiles before and after Session gains it.
    const backends = (host.agentBackends ? { agentBackends: host.agentBackends } : {}) as Partial<SessionOptions>;
    const child = Session.create({
      ...base,
      ...backends,
      provider,
      log: host.log,
      cwd: wt?.path ?? f.cwd ?? host.cwd,
      model,
      tools,
      mode,
      rules: this.rules(),
      ...(custom ? { systemPromptAppend: custom.prompt } : {}),
      subagent: { parentId: this.id, agent: target.kind === "external" ? `acp:${target.spec.id}` : agentName },
      ...(usd !== undefined ? { budget: { usd } } : {}),
      jobPollMs: 0,
    });
    const extras: Extras = { childId: child.id, model: modelRef(model) };
    this.emit({ type: "step", runId: this.id, path, kind: "prompt", status: "running", model: extras.model!, childId: child.id });
    this.live.set(child, 0);
    const unsubscribe = child.subscribe((event) => {
      if (event.type === "tool.started") {
        const a = event.call.args;
        const what = typeof a.path === "string" ? a.path : typeof a.command === "string" ? a.command : typeof a.pattern === "string" ? a.pattern : "";
        this.emit({ type: "progress", runId: this.id, path, text: `${event.call.name} ${what}`.trim().slice(0, 120) });
      } else if (event.type === "permission.requested") {
        const request = { ...event.request, title: `[${path}] ${event.request.title}` };
        this.childApprovals.set(event.request.callId, { child, request });
        this.emit({ type: "permission.requested", runId: this.id, path, request });
      } else if (event.type === "permission.resolved") {
        if (this.childApprovals.delete(event.callId)) this.emit({ type: "permission.resolved", runId: this.id, callId: event.callId });
      } else if (event.type === "assistant.message") {
        this.live.set(child, (this.live.get(child) ?? 0) + event.usage.cost);
        this.checkBudget();
      }
    });
    const onAbort = () => child.abort();
    this.signal.addEventListener("abort", onAbort, { once: true });
    const full = f.output ? `${prompt}\n\n${outputInstruction(f.output)}` : prompt;
    let finished = false;
    let endLive: (() => Promise<void>) | undefined;
    try {
      if (f.live && host.live?.start) {
        try {
          endLive = await host.live.start(f.live.apps, child);
        } catch (error) {
          throw new StepFailure(path, `live control did not start: ${errorText(error)}`);
        }
      }
      await child.prompt(full);
      if (this.signal.aborted) throw new Stopped();
      let reply = readReply(child.events());
      let output: unknown = reply.text;
      if (!reply.incomplete && f.output) {
        let parsed = parseTyped(reply.text, f.output);
        if (parsed.error !== undefined) {
          await child.prompt(`Your reply did not end with valid JSON for the schema: ${parsed.error}. Reply again, ending with a JSON object that matches the schema in a \`\`\`json block.`);
          if (this.signal.aborted) throw new Stopped();
          reply = readReply(child.events());
          if (!reply.incomplete) parsed = parseTyped(reply.text, f.output);
          if (!reply.incomplete && parsed.error !== undefined) throw new StepFailure(path, `the reply did not match the output schema: ${parsed.error}`, reply.text);
        }
        output = parsed.value;
      }
      if (reply.incomplete) throw new StepFailure(path, `the agent did not finish (${reply.reason})`, reply.text);
      // The model that answered last, after any fallback.
      const answered = child.events().findLast((e) => e.type === "assistant.message");
      if (answered?.type === "assistant.message" && answered.model) extras.model = answered.model;
      if (wt) {
        output = await this.finishWorktree(path, wt, output, true);
        finished = true;
      }
      return { output, ok: true, extras };
    } catch (error) {
      if (error instanceof StepFailure) error.extras = extras;
      throw error;
    } finally {
      await endLive?.().catch(() => undefined);
      this.signal.removeEventListener("abort", onAbort);
      unsubscribe();
      for (const [callId, entry] of this.childApprovals) if (entry.child === child) this.childApprovals.delete(callId);
      const usage = child.stats().total;
      extras.usage = usage;
      this.live.delete(child);
      this.spent += usage.cost;
      child.close();
      // A failed or stopped step keeps what it did on its branch; the folder goes either way.
      if (wt && !finished) await this.finishWorktree(path, wt, undefined, false).catch(() => undefined);
      release();
    }
  }

  private get dataDir(): string {
    return this.host.dataDir ?? join(tmpdir(), "fry-data");
  }

  /**
   * After a `worktree: true` step: commit its changes on the step's branch (as the user, "fry: <step>"),
   * remove the folder and keep the branch. The output gains `branch` and `diff` (the stat).
   */
  private async finishWorktree(path: string, wt: Worktree, output: unknown, ok: boolean): Promise<unknown> {
    const diff = await worktreeDiff(wt);
    await commitWorktree(wt, `${this.def.name} ${path}${ok ? "" : " (unfinished)"}`);
    await removeWorktree(wt);
    this.host.log.append(this.id, { type: "worktree.removed", path: wt.path, merged: false });
    const extra = { branch: wt.branch, diff: diff.stat };
    if (typeof output === "object" && output !== null && !Array.isArray(output)) return { ...output, ...extra };
    return { text: output, ...extra };
  }

  // ── scripts ────────────────────────────────────────────────────

  private async runScript(def: ScriptWorkflow): Promise<unknown> {
    const level = new Map<string, StepResult>();
    const ctx: Ctx = { inputs: this.inputs, levels: [level], vars: {}, source: def.source, soft: false, depth: 0, literal: true };
    const used = new Set<string>();
    const claim = (id: unknown): string => {
      if (typeof id !== "string" || !id.trim()) throw new Error("Every workflow step needs an id as its first argument.");
      if (used.has(id)) throw new Error(`The step id "${id}" is used twice in this run; ids are resume keys and must be unique.`);
      used.add(id);
      return id;
    };
    const api: WorkflowApi = {
      inputs: this.inputs,
      agent: async (id, fields) => {
        const step: PromptStep = { ...fields, id: claim(id), kind: "prompt" };
        return (await this.runStep(step, ctx, step.id)).output;
      },
      tool: async (id, tool, args) => {
        const step: RunStep = { id: claim(id), kind: "run", tool, args: args ?? {}, continueOnError: true };
        const r = await this.runStep(step, ctx, step.id);
        return { output: stringify(r.output), ok: r.ok };
      },
      toolIn: async (id, cwd, tool, args) => {
        const step: RunStep = { id: claim(id), kind: "run", tool, args: args ?? {}, cwd, continueOnError: true };
        const r = await this.runStep(step, ctx, step.id);
        return { output: stringify(r.output), ok: r.ok };
      },
      step: async <T>(id: string, fn: () => Promise<T>) => {
        const step: RunStep = { id: claim(id), kind: "run", tool: "(script)", args: {}, fn };
        return (await this.runStep(step, ctx, step.id)).output as T;
      },
      runId: this.id,
      mode: this.host.mode,
      cwd: this.host.cwd,
      dataDir: this.dataDir,
      info: (id) => this.infos.get(id),
      record: (event) => {
        this.host.log.append(this.id, event);
      },
      task: (info) => this.emit({ type: "task", runId: this.id, task: info }),
      warn: (text) => this.emit({ type: "warning", runId: this.id, text }),
      gate: async (id, fields) => {
        const step: GateStep = { id: claim(id), kind: "gate", gate: gateSpec(fields), continueOnError: true };
        return (await this.runStep(step, ctx, step.id)).ok;
      },
      parallel: async <T>(fns: (() => Promise<T>)[]) => {
        const settled = await Promise.allSettled(fns.map((fn) => fn()));
        const rejected = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
        if (rejected) throw rejected.reason;
        return settled.map((s) => (s as PromiseFulfilledResult<T>).value);
      },
    };
    return def.run(api);
  }
}

function gateSpec(fields: GateFields): GateStep["gate"] {
  if ("approval" in fields) return { type: "approval", text: fields.approval };
  if ("run" in fields) return typeof fields.run === "string" ? { type: "run", tool: "bash", args: { command: fields.run } } : { type: "run", tool: fields.run.tool, args: fields.run.args ?? {} };
  return { type: "review", ...fields.review };
}

/** Finished and skipped steps of a run, by path: the latest event per path wins. */
function reusableSteps(events: readonly LoggedEvent[]): Map<string, StepResult> {
  const map = new Map<string, StepResult>();
  for (const e of events) {
    if (e.type !== "workflow.step") continue;
    if (e.status === "finished") {
      const extras: Extras = { ...(e.childId ? { childId: e.childId } : {}), ...(e.model ? { model: e.model } : {}), ...(e.usage ? { usage: e.usage } : {}) };
      map.set(e.path, { output: e.output, ok: e.ok ?? true, extras });
    }
    else if (e.status === "skipped") map.set(e.path, { output: undefined, ok: false, skipped: true });
    else map.delete(e.path);
  }
  return map;
}

function readReply(events: readonly LoggedEvent[]): { text: string; incomplete: boolean; reason: string } {
  const last = events.findLast((e) => e.type === "assistant.message");
  const ended = events.findLast((e) => e.type === "turn.ended");
  const text = last?.type === "assistant.message" ? last.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim() : "";
  const reason = ended?.type === "turn.ended" ? ended.reason : "no reply";
  const stop = last?.type === "assistant.message" ? last.stopReason : undefined;
  const incomplete = reason !== "done" || stop !== "stop";
  return { text, incomplete, reason: reason === "done" && stop && stop !== "stop" ? stop : reason };
}

function outputInstruction(schema: Record<string, unknown>): string {
  return `End your reply with a JSON ${schema.type === "array" ? "array" : "object"} matching this schema in a \`\`\`json block:\n${JSON.stringify(schema, null, 2)}`;
}

/** Parse and check a typed output (§8.4): the last ```json block, else the last JSON object or list in the text. */
export function parseTyped(text: string, schema: Record<string, unknown>): { value?: unknown; error?: string } {
  const found = extractJson(text);
  if (found.error !== undefined) return found;
  const problem = validateArgs(schema, found.value) ?? checkLimits(schema, found.value, "");
  if (problem) return { error: problem.replace(/^arguments/, "the value") };
  return { value: found.value };
}

export function extractJson(text: string): { value?: unknown; error?: string } {
  const blocks = [...text.matchAll(/```json[^\n]*\n([\s\S]*?)```/gi)];
  const block = blocks.at(-1);
  if (block) {
    try {
      return { value: JSON.parse(block[1]!) };
    } catch (error) {
      return { error: `the last \`\`\`json block is not valid JSON (${errorText(error)})` };
    }
  }
  let best: { start: number; end: number; value: unknown } | undefined;
  let tried = 0;
  for (let i = text.length - 1; i >= 0 && tried < 200; i--) {
    const c = text[i];
    if (c !== "{" && c !== "[") continue;
    tried++;
    const end = matchingEnd(text, i);
    if (end < 0) continue;
    try {
      const value: unknown = JSON.parse(text.slice(i, end + 1));
      if (!best || end > best.end || (end === best.end && i < best.start)) best = { start: i, end, value };
    } catch {
      // Not JSON; keep looking.
    }
  }
  return best ? { value: best.value } : { error: "no JSON was found in the reply" };
}

function matchingEnd(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "{" || c === "[") stack.push(c === "{" ? "}" : "]");
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

/** maxItems, minItems and maxLength, which the tool-argument validator does not check. */
function checkLimits(schema: Record<string, unknown>, value: unknown, at: string): string | undefined {
  const where = at || "the value";
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${where} has ${value.length} items; at most ${schema.maxItems} are allowed`;
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${where} has ${value.length} items; at least ${schema.minItems} are needed`;
    const items = schema.items;
    if (typeof items === "object" && items !== null) {
      for (const [i, v] of value.entries()) {
        const p = checkLimits(items as Record<string, unknown>, v, `${where}[${i}]`);
        if (p) return p;
      }
    }
  } else if (typeof value === "string") {
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${where} is longer than ${schema.maxLength} characters`;
  } else if (typeof value === "object" && value !== null) {
    const props = schema.properties;
    if (typeof props === "object" && props !== null) {
      for (const [k, sub] of Object.entries(props as Record<string, Record<string, unknown>>)) {
        const v = (value as Record<string, unknown>)[k];
        if (v === undefined) continue;
        const p = checkLimits(sub, v, at ? `${at}.${k}` : k);
        if (p) return p;
      }
    }
  }
  return undefined;
}

function outputsOf(steps: StepDef[], level: Map<string, StepResult>): Record<string, unknown> {
  return Object.fromEntries(steps.map((s) => [s.id, level.get(s.id)?.output]));
}

function allOk(results: StepResult[]): boolean {
  return results.every((r) => r.skipped || r.ok);
}

function preview(output: unknown): string {
  const text = stringify(output).replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}

function firstLine(text: string): string {
  const line = text.trim().split("\n").find((l) => l.trim()) ?? "";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line || "(no output)";
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A run as the log holds it, for `fry workflow show` and the TUI's run list. */
export interface RunSummary {
  runId: string;
  name: string;
  source: string;
  inputs: Record<string, unknown>;
  status: "running" | "done" | "failed" | "stopped";
  error?: string;
  output?: unknown;
  /** Latest state of each step path, in first-seen order. */
  steps: { path: string; status: "started" | "finished" | "failed" | "skipped"; ok?: boolean; model?: string; childId?: string; cost?: number; error?: string }[];
  cost: number;
}

export function describeRun(log: EventLog, runId: string): RunSummary | undefined {
  const row = log.getSession(runId) ?? log.findSession(runId);
  if (!row) return undefined;
  const events = log.events(row.id);
  const started = events.find((e) => e.type === "workflow.started");
  if (started?.type !== "workflow.started") return undefined;
  const steps = new Map<string, RunSummary["steps"][number]>();
  let cost = 0;
  let finished: Extract<LoggedEvent, { type: "workflow.finished" }> | undefined;
  for (const e of events) {
    if (e.type === "workflow.finished") finished = e;
    if (e.type !== "workflow.step") continue;
    if (e.usage) cost += e.usage.cost;
    steps.set(e.path, {
      path: e.path,
      status: e.status,
      ...(e.ok !== undefined ? { ok: e.ok } : {}),
      ...(e.model ? { model: e.model } : {}),
      ...(e.childId ? { childId: e.childId } : {}),
      ...(e.usage ? { cost: e.usage.cost } : {}),
      ...(e.error ? { error: e.error } : {}),
    });
  }
  // A step logged after the last finish means the run was resumed and is still going.
  const lastStep = events.findLast((e) => e.type === "workflow.step");
  const running = !finished || (lastStep !== undefined && lastStep.seq > finished.seq);
  return {
    runId: row.id,
    name: started.name,
    source: started.source,
    inputs: started.inputs,
    status: running ? "running" : finished!.status,
    ...(finished?.error && !running ? { error: finished.error } : {}),
    ...(finished?.output !== undefined && !running ? { output: finished.output } : {}),
    steps: [...steps.values()],
    cost,
  };
}
