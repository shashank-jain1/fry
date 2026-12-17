import { posix } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { type ExecBackend, type ExecLaunch, type LaunchOptions, pidAlive, runCommand, scrubbedEnv } from "./types.js";

export const DEFAULT_DOCKER_IMAGE = "node:24-bookworm";

export interface DockerBackendOptions {
  /** The session's workspace. Mounted at the same path inside, and nothing else from the host. */
  workspace: string;
  sessionId: string;
  image?: string;
  /** Default "none". */
  network?: string;
  /** The docker binary. Default "docker". */
  command?: string;
  /** Called with a notice for the user, such as the image about to be pulled. */
  notify?(text: string): void;
}

/** Labels on every container Fry starts, so stale ones can be found and nothing else is touched. */
const LABEL_SESSION = "fry.session";
const LABEL_PID = "fry.pid";
const LABEL_HOST = "fry.host";

/**
 * One container per session, started on the first command and removed when the session closes.
 *
 * - `docker run -d --rm --init --name fry-<session> --user <uid>:<gid> -v <ws>:<ws> -w <ws>
 *   --network <net> --entrypoint sleep <image> infinity`. The entrypoint is replaced so any
 *   image with a `sleep` stays up (an image whose entrypoint is a server would not run the
 *   command), and `--init` puts a reaper at pid 1 so killed jobs leave no zombies.
 * - Commands: `docker exec -i -w <cwd> <container> sh -c '<record pid>; bash -c "$1"' fry <script>`,
 *   with `sh` instead of bash when the image has none. `docker exec` makes the wrapper a
 *   session and group leader inside, so killing the recorded pid's group stops the command
 *   and its children there, not just the local client.
 * - The working directory: see ExecBackend. The workspace has the same path inside and out,
 *   so a directory inside it needs no mapping; one outside it has no local counterpart.
 */
export class DockerBackend implements ExecBackend {
  readonly kind = "docker" as const;
  readonly container: string;
  readonly image: string;
  readonly network: string;
  private readonly docker: string;
  private readonly workspace: string;
  private readonly realWorkspace: string;
  private starting: Promise<string[]> | undefined;
  private shell: "bash" | "sh" = "bash";
  private started = false;
  private closed = false;

  constructor(private readonly opts: DockerBackendOptions) {
    this.workspace = opts.workspace.replace(/\/+$/, "") || "/";
    this.realWorkspace = realpath(this.workspace);
    this.image = opts.image || DEFAULT_DOCKER_IMAGE;
    this.network = opts.network || "none";
    this.docker = opts.command || "docker";
    this.container = `fry-${opts.sessionId.replace(/[^a-zA-Z0-9_.-]/g, "-")}`;
  }

  describe(): string {
    return `Docker container ${this.container} (image ${this.image}, network ${this.network})`;
  }

  sandboxed(): boolean {
    return this.network === "none";
  }

  /** Starts the container on first use. Notes only come from the call that started it. */
  async before(): Promise<string[]> {
    if (this.closed) throw new Error("The session's Docker container was already removed.");
    if (this.started) return [];
    if (this.starting) {
      await this.starting;
      return [];
    }
    this.starting = this.start();
    try {
      return await this.starting;
    } catch (error) {
      this.starting = undefined;
      throw error;
    }
  }

  async launch(script: string, cwd: string, opts: LaunchOptions = {}): Promise<ExecLaunch> {
    const pidFile = `/tmp/fry-${randomUUID().slice(0, 12)}.pid`;
    const env: string[] = [];
    for (const [k, v] of Object.entries(opts.env ?? {})) env.push("-e", `${k}=${v}`);
    // Not `exec`: the wrapper stays the group leader and removes its pid record itself.
    const wrapper = `echo $$ >${pidFile} 2>/dev/null; ${this.shell} -c "$1"; __s=$?; rm -f ${pidFile}; exit $__s`;
    const args = ["exec", "-i", "-w", this.inside(cwd) ?? this.workspace, ...env, this.container, "sh", "-c", wrapper, "fry", script];
    return {
      file: this.docker,
      args,
      env: scrubbedEnv(),
      kill: async (signal) => {
        // Numeric signals: dash rejects "kill -s TERM -<pid>" and busybox rejects "--"; "kill -15 -<pid>" works in all.
        // A killed wrapper cannot remove its pid record, so the final KILL (always sent after the grace period) does.
        const n = signal === "KILL" ? 9 : 15;
        const kill = `p=$(cat ${pidFile} 2>/dev/null) && [ -n "$p" ] && { kill -${n} -"$p" 2>/dev/null || kill -${n} "$p" 2>/dev/null; }; ${signal === "KILL" ? `rm -f ${pidFile}; ` : ""}true`;
        await runCommand(this.docker, ["exec", this.container, "sh", "-c", kill], { timeoutMs: 15_000 });
      },
      done: async () => {},
    };
  }

  async after(): Promise<string[]> {
    return [];
  }

  localPath(path: string): string | undefined {
    return this.inside(path);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.starting?.catch(() => {});
    if (this.started) await runCommand(this.docker, ["rm", "-f", this.container], { timeoutMs: 30_000 });
  }

  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    // A start still in flight finishes with a live container; the next session's stale sweep removes it.
    if (this.started || this.starting) spawnSync(this.docker, ["rm", "-f", this.container], { env: scrubbedEnv(), stdio: "ignore", timeout: 30_000 });
  }

  /** The path itself when it is in the workspace (as the container sees it), else undefined. */
  private inside(path: string): string | undefined {
    // Normalised, so a forged `<ws>/../../etc` is judged by where it really points.
    const p = posix.normalize(path).replace(/\/+$/, "") || "/";
    for (const root of [this.workspace, this.realWorkspace]) {
      if (p === root) return this.workspace;
      if (p.startsWith(`${root}/`)) return this.workspace + p.slice(root.length);
    }
    return undefined;
  }

  private async start(): Promise<string[]> {
    const notes: string[] = [];
    await this.removeStale();
    const present = await runCommand(this.docker, ["image", "inspect", "--format", "{{.Id}}", this.image], { timeoutMs: 30_000 });
    if (present.code === null) throw new Error(`Docker is not available (${this.docker}): ${present.stderr.trim()}`);
    if (present.code !== 0) {
      const note = `Docker image ${this.image} is not present locally; pulling it.`;
      this.opts.notify?.(note);
      notes.push(note);
    }
    // A container left by this same session (a crash, then a resume) would block the name.
    await this.removeIfStale(this.container);
    const uid = process.getuid?.() ?? 1000;
    const gid = process.getgid?.() ?? 1000;
    const run = await runCommand(
      this.docker,
      [
        "run",
        "-d",
        "--rm",
        "--init",
        "--name",
        this.container,
        "--label",
        `${LABEL_SESSION}=${this.opts.sessionId}`,
        "--label",
        `${LABEL_PID}=${process.pid}`,
        "--label",
        `${LABEL_HOST}=${hostname()}`,
        "--user",
        `${uid}:${gid}`,
        "-v",
        `${this.workspace}:${this.workspace}`,
        "-w",
        this.workspace,
        "--network",
        this.network,
        "--entrypoint",
        "sleep",
        this.image,
        "infinity",
      ],
      // A pull can take minutes.
      { timeoutMs: 15 * 60_000 },
    );
    if (run.code !== 0) {
      throw new Error(`Docker could not start the container, so the command was not run: ${(run.stderr || run.stdout).trim() || `exit code ${run.code}`}`);
    }
    if (this.closed) {
      await runCommand(this.docker, ["rm", "-f", this.container], { timeoutMs: 30_000 });
      throw new Error("The session closed while its Docker container was starting.");
    }
    const bash = await runCommand(this.docker, ["exec", this.container, "sh", "-c", "command -v bash"], { timeoutMs: 30_000 });
    this.shell = bash.code === 0 && bash.stdout.trim() !== "" ? "bash" : "sh";
    if (this.shell === "sh") notes.push(`The image ${this.image} has no bash; commands run with sh.`);
    this.started = true;
    return notes;
  }

  /**
   * Removes containers Fry labelled whose Fry process (on this machine) is gone. Containers
   * without Fry's labels, or from another machine sharing the daemon, are never touched.
   */
  private async removeStale(): Promise<void> {
    const list = await runCommand(
      this.docker,
      ["ps", "-a", "--filter", `label=${LABEL_SESSION}`, "--format", `{{.ID}}\t{{.Label "${LABEL_PID}"}}\t{{.Label "${LABEL_HOST}"}}`],
      { timeoutMs: 30_000 },
    );
    if (list.code !== 0) return;
    const stale: string[] = [];
    for (const line of list.stdout.split("\n")) {
      const [id, pid, host] = line.trim().split("\t");
      if (!id || host !== hostname()) continue;
      const n = Number(pid);
      if (Number.isInteger(n) && n > 0 && !pidAlive(n)) stale.push(id);
    }
    if (stale.length > 0) await runCommand(this.docker, ["rm", "-f", ...stale], { timeoutMs: 60_000 });
  }

  /** Removes one named container if Fry labelled it and its Fry process is gone. */
  private async removeIfStale(name: string): Promise<void> {
    const inspect = await runCommand(this.docker, ["inspect", "--format", `{{index .Config.Labels "${LABEL_PID}"}}\t{{index .Config.Labels "${LABEL_HOST}"}}`, name], {
      timeoutMs: 30_000,
    });
    if (inspect.code !== 0) return;
    const [pid, host] = inspect.stdout.trim().split("\t");
    const n = Number(pid);
    if (host === hostname() && Number.isInteger(n) && n > 0 && (n === process.pid || !pidAlive(n))) {
      await runCommand(this.docker, ["rm", "-f", name], { timeoutMs: 30_000 });
    }
  }
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
