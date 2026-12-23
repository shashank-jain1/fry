import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CwdMarkerFilter, cwdScript, type ExecBackend, type ExecLaunch } from "../exec/types.js";
import { gitBash, killTree as killGroup, NO_BASH, onWindows, ownGroup } from "../windows.js";
import { fitOutput } from "./condense.js";
import { type BackgroundJob, type ShellSandbox, type Tool, type ToolContext, ToolError, type ToolOutput } from "./types.js";

interface Args {
  command: string;
  timeout?: number;
  background?: boolean;
  description?: string;
  unsandboxed?: boolean;
}

const DEFAULT_TIMEOUT_S = 120;
const MAX_TIMEOUT_S = 600;
const OUTPUT_LIMIT = 30_000;
const KILL_GRACE_MS = 2000;
/** After the shell exits, how long to wait for children that still hold the output pipe. */
const DRAIN_MS = 250;
/** Output kept in memory: this much from the start and this much from the end. */
const CAPTURE_HALF = 4_000_000;

const SHELL_ENV = { NO_COLOR: "1", FORCE_COLOR: "0", PAGER: "cat", GIT_PAGER: "cat", FRY: "1" };

export const bashTool: Tool<Args> = {
  name: "bash",
  kind: "exec",
  description:
    "Run a bash command. The working directory persists between calls. stdout and stderr are merged. Timeout 120 s by default, 600 max. Use background for servers and watchers, then the job tool. Prefer read, grep, glob and edit to cat, grep, find and sed. Commands run in a sandbox: writes outside the workspace and network hosts off the allowlist fail. Set unsandboxed only when that blocks the task; the user is always asked.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout: { type: "number", description: "Seconds; default 120, max 600" },
      background: { type: "boolean", description: "Start it and return at once" },
      description: { type: "string", description: "A few words on what it does, shown to the user" },
      unsandboxed: { type: "boolean", description: "Run outside the sandbox; always asks the user" },
    },
    required: ["command"],
  },
  describe(args, state) {
    // A Docker or ssh backend replaces the OS sandbox, so there is nothing to step out of.
    if (state?.exec) return { subject: args.command, paths: [], title: `$ ${args.command}` };
    if (args.unsandboxed) return { subject: args.command, paths: [], title: `$ ${args.command}  (outside the sandbox)`, escapesSandbox: true };
    return { subject: args.command, paths: [], title: `$ ${args.command}` };
  },
  async execute(args, ctx) {
    const { state } = ctx;
    let cwd = state.shellCwd;
    let note: string | undefined;
    if (!isDirectory(cwd)) {
      note = `${cwd} no longer exists; ran in ${state.root}.`;
      cwd = state.shellCwd = state.root;
    }
    if (state.exec) {
      if (args.background) return startBackgroundExec(args.command, cwd, ctx, state.exec);
      return runForegroundExec(args, cwd, ctx, note, state.exec);
    }
    const sandbox = !args.unsandboxed && state.sandbox?.active() ? state.sandbox : undefined;
    if (args.background) return startBackground(args.command, cwd, ctx, sandbox);
    return runForeground(args, cwd, ctx, note, sandbox);
  },
};

/** How to start bash: directly, or wrapped by the sandbox. Throws a ToolError when the sandbox cannot start. */
async function launcher(script: string, cwd: string, sandbox: ShellSandbox | undefined, extra: Record<string, string> | undefined, reach?: string): Promise<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> {
  const env = { ...process.env, ...SHELL_ENV, ...extra };
  if (!sandbox) {
    const file = onWindows ? gitBash() : "bash";
    if (!file) throw new ToolError(NO_BASH);
    return { file, args: ["-c", script], env };
  }
  try {
    return await sandbox.prepare(script, cwd, env, reach);
  } catch (error) {
    throw new ToolError(`${(error as Error).message} If the command cannot work in the sandbox, retry with unsandboxed: true and the user will be asked.`);
  }
}

async function runForeground(args: Args, cwd: string, ctx: ToolContext, note: string | undefined, sandbox: ShellSandbox | undefined): Promise<ToolOutput> {
  const { state } = ctx;
  const timeout = Math.min(Math.max(args.timeout ?? DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
  const base = { command: args.command, cwd, timedOut: false };
  if (ctx.signal.aborted) {
    return { content: "[interrupted]", isError: true, details: { ...base, exitCode: null, interrupted: true } };
  }

  // After the command, record where the shell ended up so the next call starts there.
  // In the sandbox the file goes in its private temp folder, which has the same path inside.
  const cwdFile = join(sandbox ? sandbox.tmpDir : tmpdir(), `fry-cwd-${randomUUID()}`);
  const script = `exec 2>&1\n${args.command}\n__fry_status=$?\npwd ${onWindows ? "-W" : "-P"} >| ${shellQuote(onWindows ? cwdFile.replaceAll("\\", "/") : cwdFile)} 2>/dev/null\nexit $__fry_status\n`;
  const launch = await launcher(script, cwd, sandbox, state.env);
  let child: ChildProcess;
  try {
    child = spawn(launch.file, launch.args, {
      cwd,
      env: launch.env,
      stdio: ["ignore", "pipe", "pipe"],
      ...ownGroup, // so the whole tree can be stopped
    });
  } catch (error) {
    throw new ToolError(`Could not start bash: ${(error as Error).message}`);
  }

  const capture = new Capture();
  let logPath: string | undefined;
  const onData = (chunk: string) => {
    if (logPath) return void appendFileSync(logPath, stripAnsi(chunk));
    capture.add(chunk);
    ctx.progress(stripAnsi(chunk));
  };
  child.stdout?.setEncoding("utf8").on("data", onData);
  child.stderr?.setEncoding("utf8").on("data", onData);

  let timedOut = false;
  let interrupted = false;
  const stop = () => {
    killGroup(child.pid, "SIGTERM");
    setTimeout(() => killGroup(child.pid, "SIGKILL"), KILL_GRACE_MS).unref();
  };
  const timer = setTimeout(() => {
    if (interrupted) return;
    timedOut = true;
    stop();
  }, timeout * 1000);
  const onAbort = () => {
    if (timedOut) return;
    interrupted = true;
    stop();
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });

  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  try {
    exit = await new Promise((done, fail) => {
      let drain: NodeJS.Timeout | undefined;
      state.detachable.set(ctx.callId, () => done(undefined));
      child.on("error", fail);
      child.on("close", (code, signal) => {
        clearTimeout(drain);
        done({ code, signal });
      });
      // A process left running in the background can hold the pipe open; do not wait for it.
      child.on("exit", (code, signal) => {
        drain = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done({ code, signal });
        }, DRAIN_MS);
      });
    });
  } catch (error) {
    throw new ToolError(`Could not start bash: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    state.detachable.delete(ctx.callId);
  }

  if (!exit) {
    // The user wants an answer now: the command goes on as a background job.
    const id = nextJobId(state.jobs);
    logPath = state.spill.save(stripAnsi(capture.text()), `job-${ctx.callId}`);
    const job: BackgroundJob = { id, command: args.command, logPath, pid: child.pid, exitCode: undefined, kill: stop };
    child.on("exit", (code) => {
      // The last lines may still be in the pipe.
      setTimeout(() => {
        job.exitCode = code;
        rmSync(cwdFile, { force: true });
      }, DRAIN_MS);
    });
    state.jobs.set(id, job);
    return {
      content: `The user sent a message, so this command was moved to the background as ${id}. It is still running. Use job to read its output, wait for it or stop it; you will be told when it ends. Output: ${logPath}`,
      details: { ...base, exitCode: null, interrupted: false, background: true, jobId: id, logPath },
    };
  }

  const notes: string[] = note ? [note] : [];
  const blocked = sandbox?.blockedNote();
  if (blocked) notes.push(blocked);
  const moved = readCwd(cwdFile, cwd);
  if (moved) {
    state.shellCwd = moved;
    notes.push(`Working directory is now ${moved}.`);
  }
  if (timedOut) notes.push(`[timed out after ${timeout}s]`);
  else if (interrupted) notes.push("[interrupted]");
  else if (exit.code === null) notes.push(`[killed by ${exit.signal ?? "a signal"}]`);
  else if (exit.code !== 0) notes.push(`[exit code ${exit.code}]`);

  const output = cleanOutput(capture.text()) || "(no output)";
  const fit = fitOutput(state.spill, output, OUTPUT_LIMIT, `bash-${ctx.callId}`);
  const content = notes.length > 0 ? `${fit.text}\n\n${notes.join("\n")}` : fit.text;
  return {
    content,
    isError: timedOut || interrupted || exit.code !== 0,
    details: { ...base, exitCode: exit.code, timedOut, interrupted, ...(fit.path ? { spilledPath: fit.path } : {}) },
  };
}

function nextJobId(jobs: ReadonlyMap<string, unknown>): string {
  let n = jobs.size + 1;
  while (jobs.has(`job${n}`)) n++;
  return `job${n}`;
}

/** On Windows a file opened to append takes nothing from Git's bash. The log is new and empty either way. */
const LOG_FLAG = onWindows ? "w" : "a";

async function startBackground(command: string, cwd: string, ctx: ToolContext, sandbox: ShellSandbox | undefined): Promise<ToolOutput> {
  const { state } = ctx;
  const id = nextJobId(state.jobs);
  // The log lives in the session's spill folder, named by call id so it never overwrites another.
  const logPath = state.spill.save("", `job-${ctx.callId}`);
  const reach = sandbox ? join(sandbox.tmpDir, `in-${id}.sock`) : undefined;
  const launch = await launcher(command, cwd, sandbox, ctx.state.env, reach);
  const fd = openSync(logPath, LOG_FLAG);
  let child: ChildProcess;
  try {
    child = spawn(launch.file, launch.args, {
      cwd,
      env: launch.env,
      stdio: ["ignore", fd, fd],
      ...ownGroup,
    });
  } catch (error) {
    throw new ToolError(`Could not start bash: ${(error as Error).message}`);
  } finally {
    closeSync(fd);
  }
  child.unref();
  const pid = child.pid;
  const job: BackgroundJob = {
    id,
    command,
    logPath,
    pid,
    exitCode: undefined,
    ...(reach ? { reach } : {}),
    kill() {
      killGroup(pid, "SIGTERM");
      setTimeout(() => killGroup(pid, "SIGKILL"), KILL_GRACE_MS).unref();
    },
  };
  child.on("exit", (code) => {
    job.exitCode = code;
  });
  child.on("error", () => {
    job.exitCode = 127;
  });
  state.jobs.set(id, job);
  return {
    content: sandbox
      ? `Started background job ${id} in its own sandbox. Use job to wait for text in its output, read it or stop it; you will be told when it ends. Later commands cannot signal it or reach its ports; the page tool can. Output: ${logPath}`
      : `Started background job ${id} (pid ${pid}). Use job to wait for text in its output, read it or stop it; you will be told when it ends. Output: ${logPath}`,
    details: { command, exitCode: null, timedOut: false, interrupted: false, cwd, background: true, jobId: id, logPath },
  };
}

/** Runs `before` and `launch` on a backend; its failures reach the model as a plain message. */
async function prepareExec(exec: ExecBackend, script: string, cwd: string, background: boolean): Promise<{ launch: ExecLaunch; notes: string[] }> {
  try {
    const notes = await exec.before();
    const launch = await exec.launch(script, cwd, { env: SHELL_ENV, background });
    return { launch, notes };
  } catch (error) {
    throw new ToolError((error as Error).message);
  }
}

/** Stop a backend command: where it really runs first, then the local docker/ssh client. */
function stopExec(launch: ExecLaunch, pid: number | undefined): void {
  void launch.kill("TERM").finally(() => killGroup(pid, "SIGTERM"));
  setTimeout(() => {
    void launch.kill("KILL").finally(() => killGroup(pid, "SIGKILL"));
  }, KILL_GRACE_MS).unref();
}

/**
 * The foreground path for a Docker or ssh backend. Like runForeground, but the shell's final
 * directory comes back as a marker line on the client's stderr (see ExecBackend), stopping
 * a command signals it where it runs, and the backend's hooks run before and after.
 */
async function runForegroundExec(args: Args, cwd: string, ctx: ToolContext, note: string | undefined, exec: ExecBackend): Promise<ToolOutput> {
  const { state } = ctx;
  const timeout = Math.min(Math.max(args.timeout ?? DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
  const base = { command: args.command, cwd, timedOut: false, backend: exec.kind };
  if (ctx.signal.aborted) {
    return { content: "[interrupted]", isError: true, details: { ...base, exitCode: null, interrupted: true } };
  }
  const { launch, notes: before } = await prepareExec(exec, cwdScript(args.command), cwd, false);
  let child: ChildProcess;
  try {
    child = spawn(launch.file, launch.args, { cwd, env: launch.env, stdio: ["ignore", "pipe", "pipe"], ...ownGroup });
  } catch (error) {
    await launch.done();
    throw new ToolError(`Could not start ${exec.kind}: ${(error as Error).message}`);
  }

  const capture = new Capture();
  const onData = (chunk: string) => {
    if (!chunk) return;
    capture.add(chunk);
    ctx.progress(stripAnsi(chunk));
  };
  const marker = new CwdMarkerFilter();
  child.stdout?.setEncoding("utf8").on("data", onData);
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => onData(marker.push(chunk)));

  let timedOut = false;
  let interrupted = false;
  const timer = setTimeout(() => {
    if (interrupted) return;
    timedOut = true;
    stopExec(launch, child.pid);
  }, timeout * 1000);
  const onAbort = () => {
    if (timedOut) return;
    interrupted = true;
    stopExec(launch, child.pid);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });

  let exit: { code: number | null; signal: NodeJS.Signals | null };
  try {
    exit = await new Promise((done, fail) => {
      let drain: NodeJS.Timeout | undefined;
      child.on("error", fail);
      child.on("close", (code, signal) => {
        clearTimeout(drain);
        done({ code, signal });
      });
      child.on("exit", (code, signal) => {
        drain = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done({ code, signal });
        }, DRAIN_MS);
      });
    });
  } catch (error) {
    throw new ToolError(`Could not start ${exec.kind}: ${(error as Error).message}`);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onAbort);
    await launch.done();
  }
  onData(marker.flush());

  const notes: string[] = note ? [note, ...before] : [...before];
  notes.push(...(await exec.after()));
  const moved = marker.cwd === undefined ? undefined : exec.localPath(marker.cwd);
  if (moved && isDirectory(moved) && realpath(moved) !== realpath(cwd)) {
    state.shellCwd = moved;
    notes.push(`Working directory is now ${moved}.`);
  }
  if (timedOut) notes.push(`[timed out after ${timeout}s]`);
  else if (interrupted) notes.push("[interrupted]");
  else if (exit.code === null) notes.push(`[killed by ${exit.signal ?? "a signal"}]`);
  else if (exit.code !== 0) notes.push(`[exit code ${exit.code}]`);

  const output = cleanOutput(capture.text()) || "(no output)";
  const fit = fitOutput(state.spill, output, OUTPUT_LIMIT, `bash-${ctx.callId}`);
  const content = notes.length > 0 ? `${fit.text}\n\n${notes.join("\n")}` : fit.text;
  return {
    content,
    isError: timedOut || interrupted || exit.code !== 0,
    details: { ...base, exitCode: exit.code, timedOut, interrupted, ...(fit.path ? { spilledPath: fit.path } : {}) },
  };
}

/** The background path for a Docker or ssh backend: the job's pid is recorded where it runs, so kill stops it there. */
async function startBackgroundExec(command: string, cwd: string, ctx: ToolContext, exec: ExecBackend): Promise<ToolOutput> {
  const { state } = ctx;
  const id = nextJobId(state.jobs);
  const logPath = state.spill.save("", `job-${ctx.callId}`);
  const { launch, notes } = await prepareExec(exec, command, cwd, true);
  const fd = openSync(logPath, LOG_FLAG);
  let child: ChildProcess;
  try {
    child = spawn(launch.file, launch.args, { cwd, env: launch.env, stdio: ["ignore", fd, fd], ...ownGroup });
  } catch (error) {
    await launch.done();
    throw new ToolError(`Could not start ${exec.kind}: ${(error as Error).message}`);
  } finally {
    closeSync(fd);
  }
  child.unref();
  const pid = child.pid;
  const job: BackgroundJob = {
    id,
    command,
    logPath,
    pid,
    exitCode: undefined,
    kill() {
      stopExec(launch, pid);
    },
  };
  child.on("exit", (code) => {
    job.exitCode = code;
    void launch.done();
  });
  child.on("error", () => {
    job.exitCode = 127;
    void launch.done();
  });
  state.jobs.set(id, job);
  const text = `Started background job ${id} in ${exec.describe()}. Use job to wait for text in its output, read it or stop it; you will be told when it ends. Output: ${logPath}`;
  return {
    content: notes.length > 0 ? `${text}\n\n${notes.join("\n")}` : text,
    details: { command, exitCode: null, timedOut: false, interrupted: false, cwd, background: true, jobId: id, logPath, backend: exec.kind },
  };
}

/** The shell's final directory, if the command changed it. */
function readCwd(file: string, before: string): string | undefined {
  try {
    const said = readFileSync(file, "utf8").trim();
    if (!said || !isDirectory(said)) return undefined;
    // Git's bash writes C:/Users/me.
    const now = onWindows ? realpath(said) : said;
    return now === realpath(before) ? undefined : now;
  } catch {
    return undefined;
  } finally {
    rmSync(file, { force: true });
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** Keeps the start and the end of very long output, so a runaway command cannot fill memory. */
class Capture {
  private head = "";
  private tail = "";
  private dropped = 0;

  add(chunk: string): void {
    let rest = chunk;
    if (this.head.length < CAPTURE_HALF) {
      const room = CAPTURE_HALF - this.head.length;
      this.head += rest.slice(0, room);
      rest = rest.slice(room);
    }
    if (rest === "") return;
    this.tail += rest;
    if (this.tail.length > CAPTURE_HALF) {
      const cut = this.tail.length - CAPTURE_HALF;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  text(): string {
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n[… ${this.dropped} characters not kept …]\n${this.tail}`;
  }
}

// CSI, OSC, DCS/SOS/PM/APC strings, and two-character escapes.
const ANSI =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b]*(?:\u001b\\)?|\u001b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** What the model sees: no escapes, and only the final state of lines redrawn with \r (progress bars). */
export function cleanOutput(text: string): string {
  return stripAnsi(text)
    .split("\n")
    .map((line) => {
      const trimmed = line.replace(/\r+$/, "");
      return trimmed.slice(trimmed.lastIndexOf("\r") + 1);
    })
    .join("\n")
    .replace(/^\n+/, "")
    .trimEnd();
}
