import { existsSync } from "node:fs";
import type { LoggedEvent } from "../events.js";
import { shortId } from "../ids.js";
import type { EventLog } from "../log.js";
import {
  commitWorktree,
  createWorktree,
  dirtyFiles,
  gitRoot,
  type MergeResult,
  mergeWorktree,
  removeWorktree,
  slug,
  undoMerge,
  type Worktree,
  worktreeDiff,
} from "../worktree.js";
import {
  type ScriptWorkflow,
  type StartOptions,
  StepFailure,
  startWorkflow,
  type TaskInfo,
  type WorkflowApi,
  type WorkflowEvent,
  type WorkflowHost,
  type WorkflowRun,
} from "./engine.js";
import { digestOf } from "./schema.js";

/**
 * Manager mode (docs/phases/phase-4-models-and-agents.md §7): split a goal into tasks, give
 * each to an agent in its own git worktree, verify the result outside the worker, and merge
 * only what passes. It is the built-in `manager` workflow, a script workflow run by the same
 * engine as any other, so it shows on the workflow panel, logs every step, respects budgets
 * and resumes by step id. Git work (worktrees, commits, merges) runs inside `wf.step`, so a
 * resumed run does not repeat it.
 *
 * Step ids: `plan`, then per task `worktree-tN`, `work-tN-A` (attempt A), `diff-tN-A`,
 * `check-tN-A-K`, `review-tN-A`, `verdict-tN-A`, then `approve-tN`, `merge-tN`, `postcheck-tN-K`,
 * `undo-tN` or `merged-tN`.
 */

export interface ManagerTaskSpec {
  title: string;
  instructions?: string;
  /** Files the task expects to touch; a hint for the worker and the report. */
  files?: string[];
}

export interface ManagerOptions {
  goal: string;
  /** Tasks given up front: planning is skipped. */
  tasks?: (ManagerTaskSpec | string)[];
  /** Agents to hand tasks to, round-robin: "general", a custom agent, `acp:<id>` or an external id. Default: Fry's general agent. */
  agents?: string[];
  /** Commands run in each worktree, and again in the main checkout after each merge. */
  checks?: string[];
  /** Have the reviewer role read each diff. */
  review?: boolean;
  /** Retries per task after a failed verification, with the failure output appended. Default 1. */
  retries?: number;
  /** false: treat the goal as one task and skip planning. */
  split?: boolean;
  /** Model reference for planning; default `role:planner` (the session model when unset). */
  planner?: string;
  /** Model reference for reviews; default `role:reviewer`. */
  reviewer?: string;
  /** Paths a worker must not change, relative to the repository. Default PROTECTED_TASK_PATHS. */
  protectedPaths?: string[];
}

/** Paths (and folders) a delegated task may not change. */
export const PROTECTED_TASK_PATHS: readonly string[] = [".git", ".fry", ".claude", ".agents", ".env", ".github/workflows"];

export const MAX_TASKS = 8;

export interface CheckResult {
  name: string;
  ok: boolean;
  tail: string;
}

export interface TaskVerdict {
  passed: boolean;
  reasons: string[];
  checks: CheckResult[];
  review?: { model: string; verdict: "pass" | "fail"; reasons: string[]; sameModelAsWorker?: boolean };
  diff: string;
  files: string[];
  /** Files changed that the plan did not list (reported, not a failure). */
  unplanned?: string[];
}

export interface TaskReport {
  id: string;
  title: string;
  agent: string;
  status: "passed" | "failed" | "merged";
  branch: string;
  /** The merge commit, when merged. */
  commit?: string;
  attempts: number;
  verdict?: TaskVerdict;
  /** Why it failed or was not merged. */
  reasons: string[];
  /** The worker's model, as logged. */
  model?: string;
}

export interface ManagerResult {
  report: string;
  tasks: TaskReport[];
  merged: number;
  failed: number;
  /** Tracked files with uncommitted changes in the main checkout, which stopped merges. */
  dirty?: string[];
}

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      minItems: 1,
      maxItems: MAX_TASKS,
      items: {
        type: "object",
        properties: {
          title: { type: "string", maxLength: 120 },
          instructions: { type: "string" },
          files: { type: "array", items: { type: "string" } },
        },
        required: ["title", "instructions"],
      },
    },
  },
  required: ["tasks"],
};

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["pass", "fail"] },
    reasons: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "reasons"],
};

function tail(text: string, max = 2000): string {
  const t = text.trim();
  return t.length > max ? `…${t.slice(-max)}` : t;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[… ${text.length - max} more characters of diff not shown]` : text;
}

function isProtected(file: string, list: readonly string[]): boolean {
  return list.some((p) => {
    const q = p.replace(/\/+$/, "");
    return file === q || file.startsWith(`${q}/`) || (q === ".env" && /^(.*\/)?\.env(\..*)?$/.test(file));
  });
}

function asList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).map((s) => s.trim()).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((s) => s.trim()).filter(Boolean);
  return [];
}

function readTasks(value: unknown): ManagerTaskSpec[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((t): ManagerTaskSpec[] => {
    if (typeof t === "string") return t.trim() ? [{ title: t.trim(), instructions: t.trim() }] : [];
    if (typeof t === "object" && t !== null && typeof (t as ManagerTaskSpec).title === "string") {
      const spec = t as ManagerTaskSpec;
      return [{ title: spec.title, ...(spec.instructions ? { instructions: spec.instructions } : {}), ...(Array.isArray(spec.files) ? { files: spec.files.map(String) } : {}) }];
    }
    return [];
  });
}

interface Task {
  id: string;
  spec: ManagerTaskSpec;
  agent: string;
  wt: Worktree;
  attempts: number;
  verdict?: TaskVerdict;
  status: TaskReport["status"];
  reasons: string[];
  commit?: string;
}

async function run(wf: WorkflowApi): Promise<ManagerResult> {
  const goal = String(wf.inputs.goal ?? "").trim();
  if (!goal) throw new Error("Say what to do: fry delegate <goal>.");
  const agents = asList(wf.inputs.agents);
  const checks = asList(wf.inputs.checks);
  const review = wf.inputs.review === true;
  const retries = Math.max(0, Math.min(Number(wf.inputs.retries ?? 1) || 0, 3));
  const planner = String(wf.inputs.planner ?? "role:planner");
  const reviewer = String(wf.inputs.reviewer ?? "role:reviewer");
  const protectedPaths = wf.inputs.protectedPaths !== undefined ? asList(wf.inputs.protectedPaths) : [...PROTECTED_TASK_PATHS];
  const repo = await gitRoot(wf.cwd);

  const dirtyAtStart = await dirtyFiles(repo);
  if (dirtyAtStart.length > 0) {
    wf.warn(`The main checkout has uncommitted changes (${dirtyAtStart.slice(0, 5).join(", ")}${dirtyAtStart.length > 5 ? ", …" : ""}). Workers start from the last commit, and nothing will be merged until the checkout is clean.`);
  }

  // ── plan ──
  let specs = readTasks(wf.inputs.tasks);
  if (specs.length === 0 && wf.inputs.split === false) specs = [{ title: goal.split("\n")[0]!.slice(0, 120), instructions: goal }];
  if (specs.length === 0) {
    wf.task({ id: "plan", title: "Splitting the goal into tasks", agent: "planner", status: "planning", stepPath: "plan" });
    const plan = (await wf.agent("plan", {
      agent: "explore",
      model: planner,
      output: PLAN_SCHEMA,
      prompt: [
        `Split this goal into independent tasks for other coding agents: ${goal}`,
        "",
        "Each task is done by a separate agent in its own copy of the repository, at the same time as the others, and merged on its own. So:",
        "- Make tasks independent: no task may need another's result, and two tasks should not edit the same file.",
        "- If the goal is one change, return exactly one task. Do not split for the sake of it.",
        `- At most ${MAX_TASKS} tasks.`,
        "- Give each a short title, complete instructions (the agent sees nothing else), and the files it will probably touch.",
        "Read enough of the code first to name real files.",
      ].join("\n"),
    })) as { tasks: ManagerTaskSpec[] };
    specs = readTasks(plan.tasks);
    if (specs.length === 0) throw new Error("The planner found nothing to do.");
  }
  specs = specs.slice(0, MAX_TASKS);

  // ── delegate and verify, in parallel (the engine runs at most maxParallel agents at once) ──
  const runId = shortId(wf.runId);
  const tasks = await wf.parallel(
    specs.map((spec, i) => async (): Promise<Task> => {
      const id = `t${i + 1}`;
      const agent = agents.length > 0 ? agents[i % agents.length]! : "general";
      const board = (status: TaskInfo["status"], extra: Partial<TaskInfo> = {}) => wf.task({ id, title: spec.title, agent, status, ...extra });
      board("working");
      const name = `${id}-${slug(spec.title, 30)}`;
      let wt = await wf.step(`worktree-${id}`, async () => {
        const made = await createWorktree({ cwd: repo, dataDir: wf.dataDir, run: runId, task: name });
        wf.record({ type: "worktree.created", path: made.path, branch: made.branch, task: id });
        return made;
      });
      const task: Task = { id, spec, agent, wt, attempts: 0, status: "failed", reasons: [] };
      // On resume the folder may be gone; reattach it to the branch.
      const ensure = async () => {
        if (!existsSync(wt.path)) task.wt = wt = await createWorktree({ cwd: repo, dataDir: wf.dataDir, run: runId, task: name });
      };
      let feedback = "";
      for (let attempt = 1; attempt <= 1 + retries; attempt++) {
        task.attempts = attempt;
        const workId = `work-${id}-${attempt}`;
        board("working", { branch: wt.branch, stepPath: workId, attempt });
        await ensure();
        let workError: string | undefined;
        try {
          await wf.agent(workId, { agent, cwd: wt.path, prompt: workerPrompt(goal, spec, wt, feedback) });
        } catch (error) {
          if (!(error instanceof StepFailure)) throw error;
          workError = error.reason;
        }
        board("verifying", { branch: wt.branch, attempt });
        const verdict = await verify(wf, task, attempt, workError, { checks, review, reviewer, protectedPaths, ensure });
        task.verdict = verdict;
        if (verdict.passed) break;
        feedback = failureText(verdict);
      }
      task.status = task.verdict?.passed ? "passed" : "failed";
      task.reasons = task.verdict?.passed ? [] : [...(task.verdict?.reasons ?? [])];
      board(task.status, { branch: wt.branch, reasons: task.reasons, attempt: task.attempts });
      return task;
    }),
  );

  // ── merge what passed, one task at a time ──
  const passed = tasks.filter((t) => t.status === "passed");
  const dirty = passed.length > 0 ? await dirtyFiles(repo) : [];
  if (dirty.length > 0) {
    wf.warn(`Not merging: the main checkout has uncommitted changes (${dirty.slice(0, 5).join(", ")}). The passing branches are kept; merge them yourself once the checkout is clean.`);
    for (const t of passed) t.reasons.push("not merged: the main checkout has uncommitted changes");
  } else if (wf.mode === "plan") {
    for (const t of passed) t.reasons.push("not merged: plan mode makes no changes");
  } else {
    for (const t of passed) await mergeTask(wf, t, repo, checks);
  }

  // ── clean up: folders go; branches of merged tasks go, the rest are kept ──
  for (const t of tasks) {
    const existed = existsSync(t.wt.path);
    await removeWorktree(t.wt, { deleteBranch: t.status === "merged" });
    if (existed) wf.record({ type: "worktree.removed", path: t.wt.path, merged: t.status === "merged" });
  }

  // Tasks finish in any order; report them in plan order (t1, t2, …).
  const byPlan = (a: { id: string }, b: { id: string }) => Number(a.id.slice(1)) - Number(b.id.slice(1)) || a.id.localeCompare(b.id);
  const reports: TaskReport[] = [...tasks].sort(byPlan).map((t) => {
    const model = wf.info(`work-${t.id}-${t.attempts}`)?.model;
    return {
      id: t.id,
      title: t.spec.title,
      agent: t.agent,
      status: t.status,
      branch: t.wt.branch,
      ...(t.commit ? { commit: t.commit } : {}),
      attempts: t.attempts,
      ...(t.verdict ? { verdict: t.verdict } : {}),
      reasons: t.reasons,
      ...(model ? { model } : {}),
    };
  });
  const result: ManagerResult = {
    report: formatReport(reports),
    tasks: reports,
    merged: reports.filter((r) => r.status === "merged").length,
    failed: reports.filter((r) => r.status === "failed").length,
    ...(dirty.length > 0 ? { dirty } : {}),
  };
  return result;
}

function workerPrompt(goal: string, spec: ManagerTaskSpec, wt: Worktree, feedback: string): string {
  return [
    `You are doing one task of a larger goal, in a git worktree of your own (${wt.path}, branch ${wt.branch}).`,
    `The larger goal, for context: ${goal}`,
    "",
    `# Your task: ${spec.title}`,
    spec.instructions && spec.instructions !== spec.title ? spec.instructions : "",
    spec.files?.length ? `Files you will probably touch: ${spec.files.join(", ")}` : "",
    "",
    "Make the change in this folder only. Do not commit, push or switch branches: Fry checks your work, commits it and merges it.",
    "Your claim that you are done counts for nothing on its own: Fry looks at the diff and runs the checks.",
    feedback ? `\n# Your last attempt failed verification\n${feedback}\nFix these problems. Your earlier changes are still in the folder.` : "",
    "\nWhen you are done, say briefly what you changed.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

function failureText(v: TaskVerdict): string {
  const lines = v.reasons.map((r) => `- ${r}`);
  for (const c of v.checks.filter((c) => !c.ok)) lines.push(`\n\`${c.name}\` output:\n${c.tail}`);
  if (v.review?.verdict === "fail") lines.push(`\nThe reviewer said:\n${v.review.reasons.map((r) => `- ${r}`).join("\n")}`);
  return lines.join("\n");
}

interface VerifyOptions {
  checks: string[];
  review: boolean;
  reviewer: string;
  protectedPaths: string[];
  ensure: () => Promise<void>;
}

/** §7.3: diff (non-empty, no protected paths; Fry commits it), checks in the worktree, then the optional review. */
async function verify(wf: WorkflowApi, task: Task, attempt: number, workError: string | undefined, opts: VerifyOptions): Promise<TaskVerdict> {
  const { id, spec } = task;
  const diff = await wf.step(`diff-${id}-${attempt}`, async () => {
    await opts.ensure();
    const d = await worktreeDiff(task.wt, { patch: true });
    const hits = d.files.filter((f) => isProtected(f, opts.protectedPaths));
    // Fry commits the worker's changes itself, as the user; a protected change is never committed.
    const commit = d.files.length > 0 && hits.length === 0 ? await commitWorktree(task.wt, spec.title) : undefined;
    return { stat: d.stat, files: d.files, patch: clip(d.patch ?? "", 40_000), protectedHits: hits, ...(commit ? { commit } : {}) };
  });
  const reasons: string[] = [];
  if (workError) reasons.push(`the agent did not finish: ${workError}`);
  if (diff.files.length === 0) reasons.push("the agent made no changes");
  if (diff.protectedHits.length > 0) reasons.push(`it changed protected paths: ${diff.protectedHits.join(", ")}`);
  const checks: CheckResult[] = [];
  if (reasons.length === 0) {
    for (const [k, command] of opts.checks.entries()) {
      await opts.ensure();
      const r = await wf.toolIn(`check-${id}-${attempt}-${k + 1}`, task.wt.path, "bash", { command, timeout: 600 });
      checks.push({ name: command, ok: r.ok, tail: tail(r.output || "(no output; the check may not have been allowed to run)") });
      if (!r.ok) reasons.push(`the check \`${command}\` failed`);
    }
  }
  let reviewResult: TaskVerdict["review"];
  if (opts.review && reasons.length === 0) {
    const reviewId = `review-${id}-${attempt}`;
    try {
      const out = (await wf.agent(reviewId, {
        agent: "explore",
        model: opts.reviewer,
        output: REVIEW_SCHEMA,
        cwd: task.wt.path,
        prompt: [
          "Review another agent's change before it is merged. You are in its worktree and can read the files.",
          `# Task: ${spec.title}`,
          spec.instructions ?? "",
          `# Diff\n\`\`\`diff\n${diff.patch}\n\`\`\``,
          checks.length ? `# Checks\n${checks.map((c) => `${c.ok ? "passed" : "FAILED"}: ${c.name}`).join("\n")}` : "",
          'Answer "pass" only if the change does what the task asks, has no bugs you can find, and changes nothing it should not. Give concrete reasons.',
        ]
          .filter(Boolean)
          .join("\n\n"),
      })) as { verdict: "pass" | "fail"; reasons: string[] };
      const model = wf.info(reviewId)?.model ?? opts.reviewer;
      const workerModel = wf.info(`work-${id}-${attempt}`)?.model;
      reviewResult = { model, verdict: out.verdict, reasons: out.reasons, ...(workerModel && workerModel === model ? { sameModelAsWorker: true } : {}) };
      if (out.verdict !== "pass") reasons.push(`the reviewer failed it: ${out.reasons[0] ?? "no reason given"}`);
    } catch (error) {
      if (!(error instanceof StepFailure)) throw error;
      reasons.push(`the reviewer gave no verdict: ${error.reason}`);
    }
  }
  const planned = spec.files ?? [];
  const unplanned = planned.length > 0 ? diff.files.filter((f) => !planned.some((p) => f === p || f.startsWith(`${p.replace(/\/+$/, "")}/`))) : [];
  const verdict: TaskVerdict = {
    passed: reasons.length === 0,
    reasons,
    checks,
    ...(reviewResult ? { review: reviewResult } : {}),
    diff: diff.stat,
    files: diff.files,
    ...(unplanned.length > 0 ? { unplanned } : {}),
  };
  return wf.step(`verdict-${id}-${attempt}`, async () => {
    wf.record({ type: "task.verified", task: id, passed: verdict.passed, checks, ...(reviewResult ? { review: { model: reviewResult.model, verdict: reviewResult.verdict, reasons: reviewResult.reasons } } : {}) });
    return verdict;
  });
}

/** Merge one passing task: approval in every mode but full, `git merge --no-ff`, checks again, undo on failure. */
async function mergeTask(wf: WorkflowApi, t: Task, repo: string, checks: string[]): Promise<void> {
  const board = (status: TaskInfo["status"], reasons: string[] = []) => wf.task({ id: t.id, title: t.spec.title, agent: t.agent, status, branch: t.wt.branch, reasons });
  if (wf.mode !== "full" && wf.mode !== "unrestricted") {
    const v = t.verdict!;
    const approved = await wf.gate(`approve-${t.id}`, {
      approval: [
        `Merge task ${t.id} "${t.spec.title}" (${t.agent}) from ${t.wt.branch}?`,
        v.diff,
        v.checks.length ? `Checks: ${v.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.name}`).join(", ")}` : "No checks were given.",
        v.review ? `Review (${v.review.model}${v.review.sameModelAsWorker ? ", same model as the worker" : ""}): ${v.review.verdict}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    if (!approved) {
      t.reasons.push("merge declined; the branch is kept");
      board("passed", t.reasons);
      return;
    }
  }
  const merged = await wf.step(`merge-${t.id}`, async (): Promise<({ ok: true } & MergeResult) | { ok: false; error: string }> => {
    try {
      return { ok: true, ...(await mergeWorktree(t.wt, { message: `fry: merge ${t.spec.title}` })) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  if (!merged.ok) {
    t.status = "failed";
    t.reasons.push(merged.error);
    board("failed", t.reasons);
    return;
  }
  for (const [k, command] of checks.entries()) {
    const r = await wf.toolIn(`postcheck-${t.id}-${k + 1}`, repo, "bash", { command, timeout: 600 });
    if (r.ok) continue;
    const undone = await wf.step(`undo-${t.id}`, () => undoMerge(t.wt, merged));
    t.status = "failed";
    t.reasons.push(`the check \`${command}\` failed after merging; ${undone ? "the merge was undone" : "the merge could NOT be undone automatically"}`);
    if (t.verdict) t.verdict.checks.push({ name: `after merge: ${command}`, ok: false, tail: tail(r.output) });
    board("failed", t.reasons);
    return;
  }
  await wf.step(`merged-${t.id}`, async () => {
    wf.record({ type: "task.merged", task: t.id, branch: t.wt.branch, commit: merged.commit });
    return merged.commit;
  });
  t.status = "merged";
  t.commit = merged.commit;
  board("merged");
}

function formatReport(tasks: TaskReport[]): string {
  const merged = tasks.filter((t) => t.status === "merged").length;
  const failed = tasks.filter((t) => t.status === "failed").length;
  const lines = [`${tasks.length} task${tasks.length === 1 ? "" : "s"}: ${merged} merged, ${tasks.length - merged - failed} passed but not merged, ${failed} failed.`];
  for (const t of tasks) {
    const glyph = t.status === "merged" ? "✓" : t.status === "passed" ? "○" : "✗";
    const where = t.status === "merged" ? `merged as ${t.commit?.slice(0, 10)}` : `branch ${t.branch} kept`;
    lines.push(`${glyph} ${t.id} ${t.title} (${t.agent}${t.model ? `, ${t.model}` : ""}): ${t.status}, ${where}${t.attempts > 1 ? `, ${t.attempts} attempts` : ""}`);
    for (const r of t.reasons) lines.push(`    - ${r}`);
    if (t.verdict?.review?.sameModelAsWorker) lines.push("    - note: the reviewer was the same model as the worker");
    if (t.verdict?.unplanned?.length) lines.push(`    - note: changed files the plan did not list: ${t.verdict.unplanned.join(", ")}`);
  }
  return lines.join("\n");
}

export const managerWorkflow: ScriptWorkflow = {
  kind: "script",
  name: "manager",
  description: "Split a goal into tasks, give each to an agent in its own git worktree, verify the results and merge what passes (fry delegate).",
  inputs: {
    goal: { type: "string", required: true, description: "What to get done" },
    tasks: { type: "array", description: "Tasks given up front (titles, or {title, instructions, files}); skips planning" },
    agents: { type: "array", default: [], description: "Agents to hand tasks to, round-robin; Fry's general agent when empty" },
    checks: { type: "array", default: [], description: "Commands that must pass in each worktree and after each merge" },
    review: { type: "boolean", default: false, description: "Have the reviewer role read each diff" },
    retries: { type: "number", default: 1, description: "Retries per task after a failed verification" },
    split: { type: "boolean", default: true, description: "false: the goal is one task" },
    planner: { type: "string", default: "role:planner", description: "Model for planning" },
    reviewer: { type: "string", default: "role:reviewer", description: "Model for reviews" },
    protectedPaths: { type: "array", description: "Paths workers may not change" },
  },
  source: "builtin:manager",
  digest: digestOf("builtin:manager v1"),
  run,
};

/** Start a manager run (`fry delegate`, `/delegate`). The host's cwd must be inside a git repository. */
export function runManager(host: WorkflowHost, opts: ManagerOptions, start: Omit<StartOptions, "inputs"> = {}): WorkflowRun {
  const inputs: Record<string, unknown> = { goal: opts.goal };
  if (opts.tasks) inputs.tasks = opts.tasks;
  if (opts.agents) inputs.agents = opts.agents;
  if (opts.checks) inputs.checks = opts.checks;
  if (opts.review !== undefined) inputs.review = opts.review;
  if (opts.retries !== undefined) inputs.retries = opts.retries;
  if (opts.split !== undefined) inputs.split = opts.split;
  if (opts.planner) inputs.planner = opts.planner;
  if (opts.reviewer) inputs.reviewer = opts.reviewer;
  if (opts.protectedPaths) inputs.protectedPaths = opts.protectedPaths;
  return startWorkflow(managerWorkflow, host, { ...start, inputs });
}

// ── task board ───────────────────────────────────────────────────

/** One row of the task board (§7.4). */
export interface TaskRow {
  id: string;
  title: string;
  agent: string;
  status: TaskInfo["status"];
  branch?: string;
  /** The worker's or reviewer's latest tool, while it runs. */
  tool?: string;
  startedAt?: number;
  endedAt?: number;
  /** USD spent by this task's agent steps. */
  cost: number;
  reasons: string[];
  attempt?: number;
}

const TASK_STEP = /^(?:worktree|work|diff|check|review|verdict|approve|merge|postcheck|undo|merged)-(t\d+)(?:-|$)/;

/**
 * The task board's state, fed with a manager run's events (live) or rebuilt from the log
 * (`/delegate` with no arguments). The TUI renders `rows()`.
 */
export class TaskBoard {
  private readonly byId = new Map<string, TaskRow>();
  private readonly order: string[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** The planning row first, then tasks in plan order (t1, t2, …), however they interleave. */
  rows(): TaskRow[] {
    const rank = (id: string) => (id === "plan" ? -1 : /^t\d+$/.test(id) ? Number(id.slice(1)) : Number.MAX_SAFE_INTEGER);
    return this.order
      .map((id) => this.byId.get(id)!)
      .filter(Boolean)
      .sort((a, b) => rank(a.id) - rank(b.id) || this.order.indexOf(a.id) - this.order.indexOf(b.id));
  }

  private row(id: string): TaskRow | undefined {
    return this.byId.get(id);
  }

  /** Apply one workflow event; returns true when a row changed. */
  apply(event: WorkflowEvent): boolean {
    if (event.type === "task") {
      const t = event.task;
      let row = this.byId.get(t.id);
      if (!row) {
        row = { id: t.id, title: t.title, agent: t.agent, status: t.status, cost: 0, reasons: [] };
        this.byId.set(t.id, row);
        this.order.push(t.id);
      }
      if (t.id !== "plan" && this.byId.has("plan") && this.byId.get("plan")!.status === "planning") {
        const plan = this.byId.get("plan")!;
        plan.status = "passed";
        plan.endedAt = this.now();
      }
      if (row.startedAt === undefined && (t.status === "working" || t.status === "planning")) row.startedAt = this.now();
      if (t.status === "passed" || t.status === "failed" || t.status === "merged") {
        row.endedAt = this.now();
        row.tool = undefined;
      }
      row.status = t.status;
      row.title = t.title;
      row.agent = t.agent;
      if (t.branch) row.branch = t.branch;
      if (t.reasons) row.reasons = t.reasons;
      if (t.attempt !== undefined) row.attempt = t.attempt;
      return true;
    }
    if (event.type === "progress") {
      const id = event.path === "plan" ? "plan" : TASK_STEP.exec(event.path)?.[1];
      const row = id ? this.row(id) : undefined;
      if (!row) return false;
      row.tool = event.text;
      return true;
    }
    if (event.type === "step" && event.status === "finished" && event.cost) {
      const id = event.path === "plan" ? "plan" : TASK_STEP.exec(event.path)?.[1];
      const row = id ? this.row(id) : undefined;
      if (!row) return false;
      row.cost += event.cost;
      row.tool = undefined;
      return true;
    }
    return false;
  }

  /** Rebuild a finished or stopped run's board from the log. */
  static fromLog(log: EventLog, runId: string): TaskBoard {
    const board = new TaskBoard();
    const events: readonly LoggedEvent[] = log.events(runId);
    const started = events.find((e) => e.type === "workflow.started");
    const inputs = started?.type === "workflow.started" ? started.inputs : {};
    const agents = asList(inputs.agents);
    let titles: string[] = readTasks(inputs.tasks).map((t) => t.title);
    for (const e of events) {
      if (e.type === "workflow.step" && e.path === "plan" && e.status === "finished") {
        titles = readTasks((e.output as { tasks?: unknown } | undefined)?.tasks).map((t) => t.title);
        board.applyLogged({ type: "task", id: "plan", title: "Splitting the goal into tasks", agent: "planner", status: "passed", ts: e.ts });
      }
      if (e.type === "worktree.created") {
        const i = Number(e.task.slice(1)) - 1;
        board.applyLogged({ type: "task", id: e.task, title: titles[i] ?? e.task, agent: agents.length ? agents[i % agents.length]! : "general", status: "working", branch: e.branch, ts: e.ts });
      } else if (e.type === "task.verified") {
        board.applyLogged({ type: "verified", id: e.task, passed: e.passed, ts: e.ts });
      } else if (e.type === "task.merged") {
        board.applyLogged({ type: "merged", id: e.task, ts: e.ts });
      } else if (e.type === "workflow.step" && e.status !== "started" && e.usage?.cost) {
        const id = TASK_STEP.exec(e.path)?.[1] ?? (e.path === "plan" ? "plan" : undefined);
        const row = id ? board.row(id) : undefined;
        if (row) row.cost += e.usage.cost;
      }
    }
    return board;
  }

  private applyLogged(
    e: { ts: number } & ({ type: "task"; id: string; title: string; agent: string; status: TaskRow["status"]; branch?: string } | { type: "verified"; id: string; passed: boolean } | { type: "merged"; id: string }),
  ): void {
    if (e.type === "task") {
      if (!this.byId.has(e.id)) {
        this.byId.set(e.id, { id: e.id, title: e.title, agent: e.agent, status: e.status, cost: 0, reasons: [], startedAt: e.ts, ...(e.branch ? { branch: e.branch } : {}) });
        this.order.push(e.id);
      }
      return;
    }
    const row = this.byId.get(e.id);
    if (!row) return;
    row.status = e.type === "merged" ? "merged" : e.passed ? "passed" : "failed";
    row.endedAt = e.ts;
  }
}
