/**
 * The scriptable status line (Phase 6 §5.3). The user's command gets the session's state as
 * JSON on stdin; the first line it prints is drawn below the built-in status line, or in its
 * place with `"position": "replace"`.
 */
import { spawn } from "node:child_process";
import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import { gitBash, killTree, onWindows, ownGroup } from "@fry/core";

export interface StatusLineConfig {
  /** Run with `sh -c`, so `~/…` and pipes work. */
  command: string;
  position?: "below" | "replace";
}

/** What the command reads on stdin. The fields follow Claude Code's status-line input where they overlap. */
export interface StatusLineInput {
  session_id: string;
  model: { id: string; display_name: string };
  workspace: { current_dir: string; project_dir: string };
  cost: { total_cost_usd: number };
  context: { used_percent: number | null };
  mode: string;
  version: string;
}

/** Cap on what is read from the command; only the first line is used. */
const MAX_OUTPUT = 64 * 1024;

/**
 * The first line of the output, with colour (SGR) codes kept and every other escape sequence
 * removed: cursor moves, clears, OSC titles and links, and stray control characters.
 */
export function sanitizeStatusLine(output: string): string {
  const first = output.split("\n")[0] ?? "";
  let out = first
    // OSC … BEL or ST; DCS, SOS, PM and APC … ST.
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, "")
    // CSI: keep only SGR (ending in m with numeric parameters).
    .replace(/\x1b\[([0-?]*)([ -/]*)([@-~])/g, (seq, params: string, inter: string, final: string) => (final === "m" && inter === "" && /^[\d;:]*$/.test(params) ? seq : ""))
    // Any other escape: ESC and the next character.
    .replace(/\x1b(?!\[[\d;:]*m)[\s\S]?/g, "")
    .replace(/\t/g, " ")
    // C0 and C1 controls other than ESC.
    .replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f\x80-\x9f]/g, "");
  if (out.includes("\x1b[")) out += "\x1b[0m";
  return out;
}

export interface StatusLineRunnerOptions {
  /** Latest state, read when the command actually runs. */
  input: () => StatusLineInput;
  /** A new line to draw. */
  onOutput: (line: string) => void;
  /** Said once, the first time the command fails. */
  onWarning: (text: string) => void;
  cwd: string;
  /** At most one run per this many ms. */
  throttleMs?: number;
  /** A run taking longer is killed. */
  timeoutMs?: number;
}

/** Runs the status-line command, throttled, with a timeout; keeps the last good output on failure. */
export class StatusLineRunner {
  private lastStart = -Infinity;
  private running = false;
  private pending = false;
  private timer?: NodeJS.Timeout;
  private warned = false;
  private stopped = false;
  private killCurrent?: () => void;
  /** The last good output, or undefined before the first. */
  text?: string;
  /** Finished runs, for tests. */
  runs = 0;

  constructor(
    readonly config: StatusLineConfig,
    private readonly opts: StatusLineRunnerOptions,
  ) {}

  private get throttleMs(): number {
    return this.opts.throttleMs ?? 300;
  }

  /** Ask for a run: now if allowed, else once the throttle window or the run in progress ends. */
  request(): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      return;
    }
    const wait = this.lastStart + this.throttleMs - Date.now();
    if (wait > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.request();
      }, wait);
      return;
    }
    void this.runOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.killCurrent?.();
  }

  private async runOnce(): Promise<void> {
    this.running = true;
    this.pending = false;
    this.lastStart = Date.now();
    let input: string;
    try {
      input = JSON.stringify(this.opts.input());
    } catch {
      input = "{}";
    }
    const result = await this.exec(input);
    this.running = false;
    this.runs++;
    if (this.stopped) return;
    if (result.ok) {
      const line = sanitizeStatusLine(result.stdout);
      if (line !== this.text) {
        this.text = line;
        this.opts.onOutput(line);
      }
    } else if (!this.warned) {
      this.warned = true;
      this.opts.onWarning(`The status line command failed (${result.error})${this.text !== undefined ? "; showing its last output" : ""}. Fry will keep trying without saying so again.`);
    }
    if (this.pending) this.request();
  }

  private exec(input: string): Promise<{ ok: true; stdout: string } | { ok: false; error: string }> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: { ok: true; stdout: string } | { ok: false; error: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.killCurrent = undefined;
        resolve(r);
      };
      // Its own process group, so a timeout kills the whole pipeline, not just sh.
      const child = spawn((onWindows && gitBash()) || "sh", ["-c", this.config.command], { cwd: this.opts.cwd, stdio: ["pipe", "pipe", "pipe"], ...ownGroup });
      const kill = () => {
        if (onWindows) return killTree(child.pid, "SIGKILL");
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      this.killCurrent = () => {
        kill();
        done({ ok: false, error: "stopped" });
      };
      const timeoutMs = this.opts.timeoutMs ?? 1000;
      const timeout = setTimeout(() => {
        kill();
        done({ ok: false, error: `no answer within ${timeoutMs >= 1000 ? `${timeoutMs / 1000} s` : `${timeoutMs} ms`}` });
      }, timeoutMs);
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < MAX_OUTPUT) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 2000) stderr += chunk;
      });
      child.stdin.on("error", () => {});
      child.once("error", (error) => done({ ok: false, error: error.message }));
      child.once("close", (code, signal) => {
        if (code === 0) return done({ ok: true, stdout });
        const why = stderr.trim().split("\n")[0];
        done({ ok: false, error: `${signal ? `killed by ${signal}` : `exit code ${code}`}${why ? `: ${why.slice(0, 200)}` : ""}` });
      });
      child.stdin.end(input);
    });
  }
}

/**
 * The built-in status line and the script's line together: the script's below it, or alone
 * with "replace" once the script has printed something.
 */
export class StatusArea implements Component {
  constructor(
    private readonly builtin: Component,
    private readonly runner?: StatusLineRunner,
  ) {}

  render(width: number): readonly string[] {
    const line = this.runner?.text;
    if (line === undefined) return this.builtin.render(width);
    const custom = truncateToWidth(line, width);
    if (this.runner!.config.position === "replace") return [custom];
    return [...this.builtin.render(width), custom];
  }

  invalidate(): void {
    this.builtin.invalidate();
  }
}
