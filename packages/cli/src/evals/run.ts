import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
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
    tasks.push({ id: raw.id ?? name, title: raw.title ?? name, prompt: raw.prompt, check: raw.check, timeoutSec: raw.timeoutSec ?? 300, tags: raw.tags ?? [], dir });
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

/** `fry -p --json`: every session event as a JSON line. */
export function parseFry(stdout: string): ParsedRun {
  const tokens = { ...ZERO };
  let cost = 0;
  let steps = 0;
  const calls = new Set<string>();
  let error: string | undefined;
  for (const e of lines(stdout)) {
    const usage = e.usage as Record<string, unknown> | undefined;
    if ((e.type === "assistant.message" || e.type === "permission.reviewed") && usage) {
      tokens.input += num(usage.input);
      tokens.output += num(usage.output);
      tokens.cacheRead += num(usage.cacheRead);
      tokens.cacheWrite += num(usage.cacheWrite);
      cost += num(usage.cost);
      if (e.type === "assistant.message") {
        steps++;
        if (typeof e.error === "string") error = e.error;
      }
    }
    if (e.type === "tool.started") calls.add(String((e.call as { id?: string } | undefined)?.id ?? calls.size));
    if (e.type === "agent.tool") calls.add(String(e.callId));
  }
  return { tokens, cost, steps, toolCalls: calls.size, ...(error ? { error } : {}) };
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
    if (type === "error") error = JSON.stringify(e.error ?? part).slice(0, 300);
  }
  return { tokens, cost, steps, toolCalls: calls.size, ...(error ? { error } : {}) };
}

export interface RunnerCommand {
  file: string;
  args: string[];
}

/** The command that runs one task headless. `model` is the runner's own model name. */
export function runnerCommand(runner: RunnerName, prompt: string, model: string | undefined, opts: { fryBin: string; mode: string; exec?: string }): RunnerCommand {
  switch (runner) {
    case "fry":
      return { file: process.execPath, args: [opts.fryBin, "-p", "--json", "--mode", opts.mode, ...(model ? ["-m", model] : []), ...(opts.exec ? ["--exec", opts.exec] : []), prompt] };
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
    const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < 50_000_000) stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 1_000_000) stderr += d.toString();
    });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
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
  for (const task of opts.tasks) {
    for (const runner of opts.runners) {
      const model = opts.models?.[runner] ?? baselineModel(runner, opts.model);
      for (let attempt = 1; attempt <= repeat; attempt++) {
        opts.onProgress?.(`${task.id} · ${runner}${model ? ` (${model})` : ""}${repeat > 1 ? ` · attempt ${attempt}` : ""} …`);
        const result = await runAttempt(task, runner, model, attempt, runId, opts);
        results.push(result);
        appendFileSync(file, `${JSON.stringify(result)}\n`);
        opts.onResult?.(result);
      }
    }
  }
  return { runId, results, file };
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
  };
  try {
    cpSync(join(task.dir, "repo"), dir, { recursive: true });
    // A git repository, so agents that look for one find it, and the diff can be kept.
    await execIn("git", ["init", "-q"], dir, 20_000);
    await execIn("git", ["-c", "user.email=eval@fry.local", "-c", "user.name=fry-eval", "add", "-A"], dir, 20_000);
    await execIn("git", ["-c", "user.email=eval@fry.local", "-c", "user.name=fry-eval", "commit", "-qm", "start"], dir, 20_000);
    const cmd = runnerCommand(runner, task.prompt, model, { fryBin: opts.fryBin, mode: opts.mode ?? "auto-edit", ...(opts.exec ? { exec: opts.exec } : {}) });
    const run = await execIn(cmd.file, cmd.args, dir, task.timeoutSec * 1000);
    const parsed = parseRunner(runner, run.stdout);
    // The check is copied in only now: the agent could neither read nor change it.
    cpSync(join(task.dir, "check"), join(dir, "check"), { recursive: true });
    const check = await execIn("sh", ["-c", task.check], dir, 120_000);
    const passed = check.code === 0 && !check.timedOut;
    const error = run.code === null && !run.timedOut ? run.stderr.trim().split("\n").at(-1) : parsed.error;
    return {
      ...base,
      passed,
      tokens: parsed.tokens,
      cost: parsed.cost,
      durationMs: run.ms,
      steps: parsed.steps,
      toolCalls: parsed.toolCalls,
      ...(run.timedOut ? { timedOut: true } : {}),
      ...(error ? { error: error.slice(0, 300) } : {}),
      ...(passed ? {} : { checkOutput: `${check.stdout}${check.stderr}`.trim().slice(-600) }),
    };
  } catch (error) {
    return { ...base, passed: false, tokens: { ...ZERO }, cost: 0, durationMs: 0, steps: 0, toolCalls: 0, error: error instanceof Error ? error.message : String(error) };
  } finally {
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
