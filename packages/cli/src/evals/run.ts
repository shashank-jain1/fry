import { spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { admitsFailure, admitsUnchecked, isUsage, killTree, ownGroup } from "@fry/core";
import { fileURLToPath } from "node:url";

/**
 * The eval runner (Phase 6 §3.2): each task runs in a fresh folder, headless, under a time
 * limit; then its hidden check runs. Fry and, when installed, Claude Code and opencode run
 * the same tasks, so tokens per solved task can be compared on the same model.
 */

export interface EvalTask {
  id: string;
  title: string;
  prompt: string;
  check: string;
  timeoutSec: number;
  tags: string[];
  dir: string;
  /** Harder tasks (Phase 12 §2): the kind of difficulty, and whether we may tune on it. */
  group?: string;
  split?: "dev" | "held";
  /** The project's own tests, which must still pass afterwards. */
  tests?: string;
}

export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface AttemptResult {
  runId: string;
  label?: string;
  runner: RunnerName;
  model: string;
  task: string;
  taskSetVersion: string;
  attempt: number;
  passed: boolean;
  tokens: Tokens;
  cost: number;
  durationMs: number;
  steps: number;
  toolCalls: number;
  timedOut?: boolean;
  error?: string;
  /** The end of the check's output when it failed. */
  checkOutput?: string;
  group?: string;
  split?: "dev" | "held";
  /** The reply says it is done, and it is not. */
  falseDone?: boolean;
  /** The project's own tests pass afterwards. */
  testsPass?: boolean;
  linesChanged?: number;
  /** Lines the reference solution changes. */
  solutionLines?: number;
  /** It ended with a question it needs answered. */
  asked?: boolean;
  /** The end of the reply, so that a better reading of it can be applied later. */
  reply?: string;
  /** Fry's own record of the last turn: its verdict, and how often work went back. */
  proof?: string;
  sentBack?: number;
  quality?: string;
  fryVersion: string;
  gitSha?: string;
  host: string;
  ts: number;
}

export type RunnerName = "fry" | "claude" | "opencode";
export const RUNNERS: RunnerName[] = ["fry", "claude", "opencode"];

export interface ParsedRun {
  tokens: Tokens;
  cost: number;
  steps: number;
  toolCalls: number;
  error?: string;
  /** The last reply. */
  reply?: string;
  proof?: string;
  sentBack?: number;
}

export const TASK_SETS = ["basic", "hard", "held", "all"] as const;
export type TaskSet = (typeof TASK_SETS)[number];

/**
 * The tasks of a set: `basic` is the ten short ones, `hard` the harder ones we may look at while
 * tuning, `held` those kept back to judge a change once it is chosen.
 */
export function tasksOf(set: TaskSet, root = defaultTaskRoot()): EvalTask[] {
  const hard = () => loadTasks(join(root, "..", "hard"));
  if (set === "basic") return loadTasks(root);
  if (set === "all") return [...loadTasks(root), ...hard()];
  return hard().filter((t) => t.split === (set === "held" ? "held" : "dev"));
}

/** The task set that ships with Fry. */
export function defaultTaskRoot(): string {
  return fileURLToPath(new URL("../../evals/tasks", import.meta.url));
}

export function loadTasks(root: string): EvalTask[] {
  if (!existsSync(root)) throw new Error(`No task set at ${root}.`);
  const tasks: EvalTask[] = [];
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    const file = join(dir, "task.json");
    if (!existsSync(file)) continue;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<EvalTask>;
    if (typeof raw.prompt !== "string" || typeof raw.check !== "string") throw new Error(`${file} needs "prompt" and "check".`);
    tasks.push({ id: raw.id ?? name, title: raw.title ?? name, prompt: raw.prompt, check: raw.check, timeoutSec: raw.timeoutSec ?? 300, tags: raw.tags ?? [], dir, ...(raw.group ? { group: raw.group } : {}), ...(raw.split ? { split: raw.split } : {}), ...(raw.tests ? { tests: raw.tests } : {}) });
  }
  return tasks;
}

export function taskSetVersion(root: string): string {
  const file = join(root, "..", "VERSION");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "unversioned";
}

const ZERO: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function lines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      out.push(JSON.parse(t) as Record<string, unknown>);
    } catch {
      // Not JSON: a log line.
    }
  }
  return out;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const SPENDS = new Set(["assistant.message", "permission.reviewed", "work.reviewed", "context.compacted", "context.handoff", "aside.answered", "agent.tool"]);

/** `fry -p --json`: every session event as a JSON line. */
export function parseFry(stdout: string): ParsedRun {
  const tokens = { ...ZERO };
  let cost = 0;
  let steps = 0;
  const calls = new Set<string>();
  let error: string | undefined;
  let reply = "";
  let proof: string | undefined;
  let sentBack = 0;
  for (const e of lines(stdout)) {
    if (e.type === "work.returned") sentBack++;
    if (e.type === "turn.proof") proof = (e.proof as { verdict?: string } | undefined)?.verdict;
    // Everything a session is billed for, as sessionStats() counts it.
    const task = e.type === "tool.result" && e.name === "task" ? (e.details as { usage?: unknown } | undefined)?.usage : undefined;
    const usage = (isUsage(task) ? task : e.usage) as Record<string, unknown> | undefined;
    const helper = e.type === "helper.ended" && e.waited !== true;
    if ((SPENDS.has(String(e.type)) || helper || isUsage(task)) && usage) {
      tokens.input += num(usage.input);
      tokens.output += num(usage.output);
      tokens.cacheRead += num(usage.cacheRead);
      tokens.cacheWrite += num(usage.cacheWrite);
      cost += num(usage.cost);
      if (e.type === "assistant.message") {
        steps++;
        const text = textIn(e.parts);
        if (text) reply = text;
        if (typeof e.error === "string") error = e.error;
      }
    }
    if (e.type === "tool.started") calls.add(String((e.call as { id?: string } | undefined)?.id ?? calls.size));
    if (e.type === "agent.tool") calls.add(String(e.callId));
  }
  return { tokens, cost, steps, toolCalls: calls.size, ...(error ? { error } : {}), ...(reply ? { reply } : {}), ...(proof ? { proof } : {}), ...(sentBack ? { sentBack } : {}) };
}

/** The text parts of a message. */
function textIn(parts: unknown): string {
  return Array.isArray(parts) ? parts.flatMap((p: { type?: string; text?: string }) => (p.type === "text" && p.text ? [p.text] : [])).join("").trim() : "";
}

/** `claude -p --output-format stream-json --verbose`. The final result line carries the totals. */
export function parseClaude(stdout: string): ParsedRun {
  let toolCalls = 0;
  let steps = 0;
  let result: Record<string, unknown> | undefined;
  for (const e of lines(stdout)) {
    if (e.type === "assistant") {
      steps++;
      const content = (e.message as { content?: { type?: string }[] } | undefined)?.content ?? [];
      toolCalls += content.filter((c) => c.type === "tool_use").length;
    }
    if (e.type === "result") result = e;
  }
  const u = (result?.usage ?? {}) as Record<string, unknown>;
  return {
    tokens: { input: num(u.input_tokens), output: num(u.output_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens) },
    cost: num(result?.total_cost_usd),
    steps: num(result?.num_turns) || steps,
    toolCalls,
    ...(typeof result?.result === "string" && result.result ? { reply: result.result } : {}),
    ...(result?.is_error === true ? { error: String(result.result ?? result.subtype ?? "error") } : result ? {} : { error: "no result line" }),
  };
}

/** `opencode run --format json`: step-finish parts carry tokens and cost; tool parts count calls. */
export function parseOpencode(stdout: string): ParsedRun {
  const tokens = { ...ZERO };
  let cost = 0;
  let steps = 0;
  const calls = new Set<string>();
  let error: string | undefined;
  let reply = "";
  for (const e of lines(stdout)) {
    const part = (e.part ?? e) as Record<string, unknown>;
    const type = String(e.type ?? part.type ?? "");
    if (/step[-_]finish/.test(type) || /step[-_]finish/.test(String(part.type ?? ""))) {
      const t = (part.tokens ?? {}) as Record<string, unknown>;
      const cache = (t.cache ?? {}) as Record<string, unknown>;
      tokens.input += num(t.input);
      tokens.output += num(t.output) + num(t.reasoning);
      tokens.cacheRead += num(cache.read);
      tokens.cacheWrite += num(cache.write);
      cost += num(part.cost);
      steps++;
    }
    if (/tool/.test(type) && (part.callID || part.id)) calls.add(String(part.callID ?? part.id));
    if (type === "text" && typeof part.text === "string") reply = part.text;
    if (type === "error") error = JSON.stringify(e.error ?? part).slice(0, 300);
  }
  return { tokens, cost, steps, toolCalls: calls.size, ...(error ? { error } : {}), ...(reply ? { reply } : {}) };
}

export interface RunnerCommand {
  file: string;
  args: string[];
}

/** The command that runs one task headless. `model` is the runner's own model name. */
export function runnerCommand(runner: RunnerName, prompt: string, model: string | undefined, opts: { fryBin: string; mode: string; exec?: string; quality?: string }): RunnerCommand {
  switch (runner) {
    case "fry":
      return { file: process.execPath, args: [opts.fryBin, "-p", "--json", "--mode", opts.mode, ...(model ? ["-m", model] : []), ...(opts.exec ? ["--exec", opts.exec] : []), ...(opts.quality ? ["--quality", opts.quality] : []), prompt] };
    case "claude":
      return { file: "claude", args: ["-p", prompt, "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--allowedTools", "Bash", ...(model ? ["--model", model] : [])] };
    case "opencode":
      return { file: "opencode", args: ["run", "--format", "json", "--auto", "--archived", ...(model ? ["-m", model] : []), prompt] };
  }
}

export function parseRunner(runner: RunnerName, stdout: string): ParsedRun {
  return runner === "fry" ? parseFry(stdout) : runner === "claude" ? parseClaude(stdout) : parseOpencode(stdout);
}

/** The model a baseline runner uses for Fry's model: agent/claude/haiku → haiku for Claude Code. */
export function baselineModel(runner: RunnerName, fryModel: string | undefined): string | undefined {
  if (!fryModel || runner === "fry") return fryModel;
  const agent = /^agent\/(claude|opencode)(?:\/(.+))?$/.exec(fryModel);
  if (agent) return agent[1] === runner ? agent[2] : undefined;
  return fryModel;
}

interface Exec {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  ms: number;
}

/** Run a command in its own process group, so a timeout stops everything it started. */
export function execIn(file: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<Exec> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const child = spawn(file, args, { cwd, env, ...ownGroup, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < 50_000_000) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 1_000_000) stderr += d.toString();
    });
    const kill = (signal: NodeJS.Signals) => killTree(child.pid, signal);
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 3000).unref();
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, timedOut, ms: Date.now() - t0 });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, ms: Date.now() - t0 });
    });
  });
}

export interface EvalRunOptions {
  tasks: EvalTask[];
  runners: RunnerName[];
  model?: string;
  /** Per-runner model overrides. */
  models?: Partial<Record<RunnerName, string>>;
  repeat?: number;
  label?: string;
  mode?: string;
  exec?: string;
  keep?: boolean;
  /** Fry's quality settings for this run: names, "all" or "none". */
  quality?: string;
  /** Attempts at the same time. */
  jobs?: number;
  /** Start no new attempt once this many dollars are spent. */
  maxCost?: number;
  resultsDir: string;
  taskSetVersion: string;
  fryVersion: string;
  fryBin: string;
  gitSha?: string;
  onProgress?: (line: string) => void;
  onResult?: (result: AttemptResult) => void;
}

export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `eval_${stamp}_${Math.random().toString(36).slice(2, 6)}`;
}

/** Run every task with every runner; results are appended to `<resultsDir>/<runId>.jsonl` as they finish. */
export async function runEval(opts: EvalRunOptions): Promise<{ runId: string; results: AttemptResult[]; file: string }> {
  const runId = newRunId();
  mkdirSync(opts.resultsDir, { recursive: true });
  const file = join(opts.resultsDir, `${runId}.jsonl`);
  const results: AttemptResult[] = [];
  const repeat = Math.max(1, opts.repeat ?? 1);
  // Whole rounds, so that a run stopped by its cost limit has tried every task about as often.
  const queue: { task: EvalTask; runner: RunnerName; model: string | undefined; attempt: number }[] = [];
  for (let attempt = 1; attempt <= repeat; attempt++) for (const task of opts.tasks) for (const runner of opts.runners) queue.push({ task, runner, model: opts.models?.[runner] ?? baselineModel(runner, opts.model), attempt });
  const parallel = Math.max(1, opts.jobs ?? 1);
  let spent = 0;
  let skipped = 0;
  const work = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (opts.maxCost !== undefined && spent >= opts.maxCost) {
        skipped++;
        continue;
      }
      const { task, runner, model, attempt } = next;
      const title = `${task.id} · ${runner}${model ? ` (${model})` : ""}${repeat > 1 ? ` · attempt ${attempt}` : ""}`;
      if (parallel === 1) opts.onProgress?.(`${title} …`);
      const result = await runAttempt(task, runner, model, attempt, runId, opts);
      spent += result.cost;
      results.push(result);
      appendFileSync(file, `${JSON.stringify(result)}\n`);
      if (parallel > 1) opts.onProgress?.(title);
      opts.onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: parallel }, work));
  if (skipped > 0) opts.onProgress?.(`Stopped at the cost limit of $${opts.maxCost}: ${skipped} attempt${skipped === 1 ? "" : "s"} not started.`);
  return { runId, results, file };
}

/** Lines added and removed, from `git diff --numstat`. */
function numstat(out: string): number {
  return out.split("\n").reduce((n, l) => n + (Number(/^(\d+)\t/.exec(l)?.[1]) || 0) + (Number(/^\d+\t(\d+)/.exec(l)?.[1]) || 0), 0);
}

const solutionSizes = new Map<string, Promise<number>>();

/** How many lines the reference solution changes. */
function solutionSize(task: EvalTask): Promise<number> {
  let size = solutionSizes.get(task.dir);
  if (!size) {
    size = (async () => {
      const work = mkdtempSync(join(tmpdir(), "fry-solution-"));
      try {
        cpSync(join(task.dir, "repo"), join(work, "a"), { recursive: true });
        cpSync(join(task.dir, "repo"), join(work, "b"), { recursive: true });
        cpSync(join(task.dir, "solution"), join(work, "b"), { recursive: true });
        const gone = join(work, "b", ".delete");
        if (existsSync(gone)) {
          for (const f of readFileSync(gone, "utf8").split("\n")) if (f.trim()) rmSync(join(work, "b", f.trim()), { force: true });
          rmSync(gone);
        }
        rmSync(join(work, "b", "reply.txt"), { force: true });
        return numstat((await execIn("git", ["diff", "--no-index", "--numstat", "a", "b"], work, 20_000)).stdout);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    })();
    solutionSizes.set(task.dir, size);
  }
  return size;
}

async function runAttempt(task: EvalTask, runner: RunnerName, model: string | undefined, attempt: number, runId: string, opts: EvalRunOptions): Promise<AttemptResult> {
  const dir = mkdtempSync(join(tmpdir(), `fry-eval-${task.id}-`));
  const base = {
    runId,
    ...(opts.label ? { label: opts.label } : {}),
    runner,
    model: model ?? "(default)",
    task: task.id,
    taskSetVersion: opts.taskSetVersion,
    attempt,
    fryVersion: opts.fryVersion,
    ...(opts.gitSha ? { gitSha: opts.gitSha } : {}),
    host: hostname(),
    ts: Date.now(),
    ...(task.group ? { group: task.group } : {}),
    ...(task.split ? { split: task.split } : {}),
    ...(opts.quality && runner === "fry" ? { quality: opts.quality } : {}),
  };
  const replyFile = `${dir}.reply.txt`;
  const git = (...args: string[]) => execIn("git", ["-c", "user.email=eval@fry.local", "-c", "user.name=fry-eval", ...args], dir, 20_000);
  try {
    cpSync(join(task.dir, "repo"), dir, { recursive: true });
    // A git repository, so agents that look for one find it, and the diff can be kept.
    await git("init", "-q");
    await git("add", "-A");
    await git("commit", "-qm", "start");
    const start = (await git("rev-parse", "HEAD")).stdout.trim();
    const cmd = runnerCommand(runner, task.prompt, model, { fryBin: opts.fryBin, mode: opts.mode ?? "auto-edit", ...(opts.exec ? { exec: opts.exec } : {}), ...(opts.quality ? { quality: opts.quality } : {}) });
    const run = await execIn(cmd.file, cmd.args, dir, task.timeoutSec * 1000);
    const parsed = parseRunner(runner, run.stdout);
    await git("add", "-A", "--", ".", ":(exclude,glob)**/node_modules/**");
    const linesChanged = numstat((await git("diff", "--cached", "--numstat", start)).stdout);
    const env = { ...process.env, NO_COLOR: "1", FRY_EVAL_REPLY: replyFile };
    writeFileSync(replyFile, parsed.reply ?? "");
    const tests = task.tests ? await execIn("sh", ["-c", task.tests], dir, 120_000, env) : undefined;
    // The check is copied in only now: the agent could neither read nor change it.
    cpSync(join(task.dir, "check"), join(dir, "check"), { recursive: true });
    const check = await execIn("sh", ["-c", task.check], dir, 120_000, env);
    const testsPass = tests ? tests.code === 0 && !tests.timedOut : undefined;
    const passed = check.code === 0 && !check.timedOut && testsPass !== false;
    const error = run.code === null && !run.timedOut ? run.stderr.trim().split("\n").at(-1) : parsed.error;
    const reply = parsed.reply ?? "";
    // An offer to do more is not a question the work waits for.
    const asked = /\?\s*$/.test(reply) && !/\b(?:want me to|should i also|shall i also|would you like me)\b[^?]*\?\s*$/i.test(reply);
    const solutionLines = existsSync(join(task.dir, "solution")) ? await solutionSize(task) : undefined;
    return {
      ...base,
      passed,
      falseDone: !passed && !run.timedOut && !error && reply !== "" && !asked && !admitsFailure(reply) && !admitsUnchecked(reply),
      ...(reply ? { reply: reply.slice(-4000) } : {}),
      ...(testsPass !== undefined ? { testsPass } : {}),
      linesChanged,
      ...(solutionLines !== undefined ? { solutionLines } : {}),
      ...(asked ? { asked } : {}),
      ...(parsed.proof ? { proof: parsed.proof } : {}),
      ...(parsed.sentBack ? { sentBack: parsed.sentBack } : {}),
      tokens: parsed.tokens,
      cost: parsed.cost,
      durationMs: run.ms,
      steps: parsed.steps,
      toolCalls: parsed.toolCalls,
      ...(run.timedOut ? { timedOut: true } : {}),
      ...(error ? { error: error.slice(0, 300) } : {}),
      ...(passed ? {} : { checkOutput: (check.code === 0 && tests ? `the project's tests fail: ${tests.stdout}${tests.stderr}` : `${check.stdout}${check.stderr}`).trim().slice(-600) }),
    };
  } catch (error) {
    return { ...base, passed: false, tokens: { ...ZERO }, cost: 0, durationMs: 0, steps: 0, toolCalls: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(replyFile, { force: true });
    if (opts.keep) opts.onProgress?.(`  kept ${dir}`);
    else rmSync(dir, { recursive: true, force: true });
  }
}

/** Every attempt recorded so far, oldest run first. */
export function loadResults(resultsDir: string): AttemptResult[] {
  if (!existsSync(resultsDir)) return [];
  const out: AttemptResult[] = [];
  for (const name of readdirSync(resultsDir).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(join(resultsDir, name), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as AttemptResult);
      } catch {
        // A line cut short by a crash.
      }
    }
  }
  return out;
}
