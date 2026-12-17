import { spawn } from "node:child_process";

/**
 * Where bash runs its commands (Phase 6 §4). "local" is the default and means no backend:
 * bash spawns the shell itself, inside the OS sandbox when that is on.
 */
export type ExecBackendKind = "local" | "docker" | "ssh";

/** The `exec` block of the user's config. Only the user's config and the command line may set it. */
export interface ExecConfig {
  backend?: ExecBackendKind;
  docker?: {
    /** Default "node:24-bookworm". */
    image?: string;
    /** Docker network for the container. Default "none": no network at all. */
    network?: string;
    /** The docker binary. Default "docker". */
    command?: string;
  };
  ssh?: {
    /** A host as the user's ssh config knows it ("devbox", "me@10.0.0.2"). */
    host?: string;
    /** Parent folder on the remote host. Default "~/fry-work". */
    dir?: string;
    /** rsync patterns never copied either way, besides .git and .gitignore'd paths. */
    exclude?: string[];
    /** The ssh binary. Default "ssh". */
    command?: string;
    /** The rsync binary. Default "rsync". */
    rsync?: string;
  };
}

/** A command ready to spawn locally, plus how to stop it where it really runs. */
export interface ExecLaunch {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /**
   * Signal the process where it runs (inside the container, on the remote host): the
   * whole process group, so children stop too. Killing the local `docker exec` or `ssh`
   * client alone would leave the command running. Never throws.
   */
  kill(signal: "TERM" | "KILL"): Promise<void>;
  /** Call once the local client has exited: removes the pid record. Never throws. */
  done(): Promise<void>;
}

export interface LaunchOptions {
  /** Extra variables for the command, such as NO_COLOR. The host's own environment is not passed in. */
  env?: Record<string, string>;
  background?: boolean;
}

/**
 * Runs bash's commands somewhere other than this machine's shell. Only bash uses it: the
 * file tools keep working on local files.
 *
 * The working directory: bash's script ends by writing a marker line with `pwd -P` to the
 * shell's original stderr (fd 3, saved before stderr is merged into stdout). The
 * `docker exec` and `ssh` clients carry the command's stderr back on the local child's
 * stderr, so bash reads the final directory from there without a second round trip or a
 * file both sides can see. See `cwdScript` and `CwdMarkerFilter`.
 */
export interface ExecBackend {
  readonly kind: Exclude<ExecBackendKind, "local">;
  /** One line for notices and the tool result, e.g. "Docker container fry-x (node:24-bookworm, network none)". */
  describe(): string;
  /**
   * True when a command can change nothing but the workspace and cannot reach the
   * network, so the permission engine may treat it as sandboxed (auto-edit allows it).
   * Docker with network "none": true. Docker with a network, or SSH: false.
   */
  sandboxed(): boolean;
  /**
   * Run before each command: starts the container on first use, or pushes the workspace
   * to the remote host. Throws an Error with a message for the model when it cannot.
   * Returns notes for the tool result (such as "Pulling image …").
   */
  before(): Promise<string[]>;
  /** How to spawn `script` with the working directory `cwd` (a local path). */
  launch(script: string, cwd: string, opts?: LaunchOptions): Promise<ExecLaunch>;
  /** Run after each foreground command: pulls changed files back. Returns notes. Never throws. */
  after(): Promise<string[]>;
  /** The local path for a directory the command ended in, or undefined when it has none. */
  localPath(path: string): string | undefined;
  /** At session end: removes the container, closes the shared ssh connection. Never throws. */
  close(): Promise<void>;
  /** The same as close, synchronously, for process exit. */
  closeSync(): void;
}

/** Starts the marker line that carries the shell's final directory on stderr. */
export const CWD_MARKER = "\u001eFRY_CWD:";

/**
 * Wrap a command for a backend: stdout and stderr merged, the final directory written to the
 * original stderr as a marker line, and the command's exit status kept. POSIX sh is enough.
 */
export function cwdScript(command: string): string {
  return `exec 3>&2 2>&1\n${command}\n__fry_status=$?\nprintf '${CWD_MARKER}%s\\n' "$(pwd -P)" >&3 2>/dev/null\nexit $__fry_status\n`;
}

/**
 * Splits a backend client's stderr into ordinary output (the client's own errors) and the
 * cwd marker. Works on whole lines; `flush` returns any unterminated rest.
 */
export class CwdMarkerFilter {
  cwd: string | undefined;
  private rest = "";

  /** Feed a chunk; returns the part that is ordinary output. */
  push(chunk: string): string {
    const text = this.rest + chunk;
    const cut = text.lastIndexOf("\n");
    if (cut < 0) {
      this.rest = text;
      return "";
    }
    this.rest = text.slice(cut + 1);
    return this.take(text.slice(0, cut + 1));
  }

  flush(): string {
    const text = this.rest;
    this.rest = "";
    return this.take(text);
  }

  private take(text: string): string {
    const kept: string[] = [];
    for (const line of text.split("\n")) {
      const at = line.indexOf(CWD_MARKER);
      if (at >= 0) {
        this.cwd = line.slice(at + CWD_MARKER.length);
        const before = line.slice(0, at);
        if (before) kept.push(before);
        continue;
      }
      kept.push(line);
    }
    return kept.join("\n");
  }
}

/** Environment variables that never reach a backend: model keys (the same rule as the OS sandbox). */
/** Names that hold secrets: keys, tokens, passwords, credentials, connection strings with them. */
const SECRET_ENV_NAME = /(^|_)(KEY|KEYS|APIKEY|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD_?HASH|CREDENTIAL|CREDENTIALS|AUTH|COOKIE|PAT|DSN|PRIVATE)(_|$)|^(DATABASE|REDIS|MONGO(DB)?|POSTGRES|MYSQL|AMQP)_URL$|_API_KEY|ACCESS_KEY/i;
/** Agent sockets the docker, ssh and rsync clients themselves need; they hold no secret in the value. */
const KEEP_ENV = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]);

/** True for an environment variable whose value should never reach a command Fry runs. */
export function isSecretEnv(name: string): boolean {
  return !KEEP_ENV.has(name) && SECRET_ENV_NAME.test(name);
}

/** @deprecated kept for callers; use isSecretEnv. */
export const EXEC_SCRUBBED_ENV = { test: (name: string) => isSecretEnv(name) };

/** The host environment without secrets: what the local docker/ssh/rsync clients get. */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && !isSecretEnv(k)) clean[k] = v;
  return clean;
}

export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run a helper command (docker, ssh, rsync) to completion. Never throws: a spawn failure is code null. */
export function runCommand(file: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, { env: opts.env ?? scrubbedEnv(), stdio: ["pipe", "pipe", "pipe"], ...(opts.cwd ? { cwd: opts.cwd } : {}) });
    } catch (error) {
      resolve({ code: null, stdout, stderr: (error as Error).message });
      return;
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill("SIGKILL");
          stderr += `\n[timed out after ${opts.timeoutMs} ms]`;
        }, opts.timeoutMs)
      : undefined;
    child.stdout?.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
    });
    child.stderr?.setEncoding("utf8").on("data", (c: string) => {
      stderr += c;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });
}

/** True when a process with this pid exists on this machine. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
