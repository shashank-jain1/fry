import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix } from "node:path";
import { type ExecBackend, type ExecLaunch, type LaunchOptions, runCommand, scrubbedEnv, shellQuote } from "./types.js";

export const DEFAULT_SSH_DIR = "~/fry-work";

export interface SshBackendOptions {
  /** The session's workspace: the local files are the truth. */
  workspace: string;
  /** A host as the user's ssh config knows it. */
  host: string;
  /** Parent folder on the remote host. Default "~/fry-work"; "~/" means the remote home. */
  dir?: string;
  /** rsync patterns never copied either way, besides .git and .gitignore'd paths. */
  exclude?: string[];
  /** The ssh binary. Default "ssh". */
  command?: string;
  /** The rsync binary. Default "rsync". */
  rsync?: string;
  /**
   * A short folder for the shared connection's socket (socket paths are limited to about
   * 107 bytes). Default `<tmpdir>/fry-<uid>`.
   */
  runDir?: string;
}

/** Files at push time: workspace-relative name → size. */
type Manifest = Map<string, number>;

/**
 * Runs commands on a remote host over one shared ssh connection, with the workspace copied
 * there before each command and changes copied back after.
 *
 * - **Connection:** `ssh -T -o ControlMaster=auto -o ControlPath=<runDir>/cm-%C
 *   -o ControlPersist=300 -o BatchMode=yes <host> '<command>'`. BatchMode means ssh never
 *   prompts (a prompt would fight the TUI for the terminal): keys or an agent must work.
 *   Fry passes no host-key options and adds no keys or known hosts; the user's own ssh
 *   config decides.
 * - **Remote folder:** `<dir>/<workspace name>-<hash of its path>`, kept between sessions so
 *   later pushes only send changes.
 * - **Push** (before each command): `rsync -az --delete`, excluding `.git`, the configured
 *   patterns and anything `.gitignore` names. Excluded paths on the remote side are never
 *   deleted by it, so ignored build output stays there. Just before, the same filters list
 *   the local files (`rsync -n`), with sizes: the manifest.
 * - **Pull** (after each command): `rsync -az --update` brings back what the command changed
 *   or created, never overwriting a file edited locally since. Then a dry run with
 *   `--delete` names files that exist locally but no longer remotely; each is deleted
 *   locally only if it was in the manifest with the same size and has not been modified
 *   since the push started. So an edit made meanwhile is never lost.
 * - **Working directory:** see ExecBackend. The remote path under the remote folder maps to
 *   the same relative path in the workspace.
 * - **Background jobs:** pushed before they start. What they change comes back with the
 *   next command's pull, which runs before that command's push so the push cannot delete it.
 */
export class SshBackend implements ExecBackend {
  readonly kind = "ssh" as const;
  readonly host: string;
  /** The remote folder as ssh and rsync are given it: relative to the remote home, or absolute. */
  readonly remoteDir: string;
  private remoteAbs: string | undefined;
  private readonly workspace: string;
  private readonly realWorkspace: string;
  private readonly ssh: string;
  private readonly rsync: string;
  private readonly controlPath: string;
  private readonly runDir: string;
  private readonly excludes: string[];
  private ready: Promise<void> | undefined;
  private manifest: Manifest | undefined;
  private pushStart = 0;
  /** A background job may have changed remote files since the last pull. */
  private remoteDirty = false;
  private runningJobs = 0;
  private closed = false;

  constructor(opts: SshBackendOptions) {
    if (!opts.host) throw new Error("The ssh backend needs a host.");
    // A "host" starting with "-" would be read as an ssh option.
    if (opts.host.startsWith("-")) throw new Error(`Not an ssh host: ${opts.host}`);
    this.host = opts.host;
    this.workspace = opts.workspace.replace(/\/+$/, "") || "/";
    this.realWorkspace = realpath(this.workspace);
    this.ssh = opts.command || "ssh";
    this.rsync = opts.rsync || "rsync";
    this.runDir = opts.runDir ?? join(tmpdir(), `fry-${process.getuid?.() ?? "user"}`);
    this.controlPath = join(this.runDir, "cm-%C");
    this.excludes = opts.exclude ?? [];
    const hash = createHash("sha256").update(this.realWorkspace).digest("hex").slice(0, 10);
    const name = `${basename(this.realWorkspace) || "root"}-${hash}`;
    let dir = (opts.dir ?? DEFAULT_SSH_DIR).replace(/\/+$/, "");
    // ssh commands and rsync paths start in the remote home, so "~/x" is just "x".
    if (dir === "~") dir = "";
    else if (dir.startsWith("~/")) dir = dir.slice(2);
    this.remoteDir = dir ? `${dir}/${name}` : name;
  }

  describe(): string {
    return `ssh ${this.host} (in ${this.remoteAbs ?? this.remoteDir})`;
  }

  /** Nothing contains a command on the remote host. */
  sandboxed(): boolean {
    return false;
  }

  async before(): Promise<string[]> {
    if (this.closed) throw new Error("The session's ssh connection was already closed.");
    this.ready ??= this.connect().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    await this.ready;
    const notes: string[] = [];
    // Bring back what background jobs wrote first, or the push would delete it remotely.
    if (this.remoteDirty || this.runningJobs > 0) notes.push(...(await this.pull()));
    await this.push();
    return notes;
  }

  async launch(script: string, cwd: string, opts: LaunchOptions = {}): Promise<ExecLaunch> {
    const pidFile = `/tmp/fry-${randomUUID().slice(0, 12)}.pid`;
    const exports = Object.entries(opts.env ?? {})
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `${k}=${shellQuote(v)}`);
    // sshd starts the command as a session leader, so the recorded pid's group is the whole command.
    const remote = [
      `cd ${shellQuote(this.remoteCwd(cwd))} || exit 1`,
      ...(exports.length > 0 ? [`export ${exports.join(" ")}`] : []),
      `echo $$ >${pidFile} 2>/dev/null`,
      `bash -c ${shellQuote(script)}`,
      `__s=$?; rm -f ${pidFile}; exit $__s`,
    ].join("; ");
    if (opts.background) {
      this.remoteDirty = true;
      this.runningJobs++;
    }
    let finished = false;
    return {
      file: this.ssh,
      args: [...this.sshOptions(), this.host, remote],
      env: scrubbedEnv(),
      kill: async (signal) => {
        // Numeric signals: dash rejects "kill -s TERM -<pid>" and busybox rejects "--"; "kill -15 -<pid>" works in all.
        // A killed wrapper cannot remove its pid record, so the final KILL (always sent after the grace period) does.
        const n = signal === "KILL" ? 9 : 15;
        const kill = `p=$(cat ${pidFile} 2>/dev/null) && [ -n "$p" ] && { kill -${n} -"$p" 2>/dev/null || kill -${n} "$p" 2>/dev/null; }; ${signal === "KILL" ? `rm -f ${pidFile}; ` : ""}true`;
        await runCommand(this.ssh, [...this.sshOptions(), this.host, kill], { timeoutMs: 30_000 });
      },
      done: async () => {
        if (finished) return;
        finished = true;
        if (opts.background) {
          this.runningJobs--;
          this.remoteDirty = true;
        }
      },
    };
  }

  async after(): Promise<string[]> {
    if (!this.ready || this.closed) return [];
    return this.pull();
  }

  localPath(path: string): string | undefined {
    const root = this.remoteAbs;
    if (!root) return undefined;
    const p = posix.normalize(path).replace(/\/+$/, "") || "/";
    if (p === root) return this.workspace;
    if (p.startsWith(`${root}/`)) return this.workspace + p.slice(root.length);
    return undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (!this.ready) return;
    await this.ready.catch(() => {});
    await runCommand(this.ssh, ["-o", `ControlPath=${this.controlPath}`, "-O", "exit", this.host], { timeoutMs: 10_000 });
  }

  closeSync(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.ready) return;
    spawnSync(this.ssh, ["-o", `ControlPath=${this.controlPath}`, "-O", "exit", this.host], { env: scrubbedEnv(), stdio: "ignore", timeout: 10_000 });
  }

  // ── internals ─────────────────────────────────────────────────

  private sshOptions(): string[] {
    return ["-T", "-o", "ControlMaster=auto", "-o", `ControlPath=${this.controlPath}`, "-o", "ControlPersist=300", "-o", "BatchMode=yes"];
  }

  /** rsync's -e: the ssh command and options, quoted the way rsync splits it (quotes, no backslashes). */
  private rsyncShell(): string {
    return [this.ssh, ...this.sshOptions()].map((s) => (/[\s'"]/.test(s) ? (s.includes("'") ? `"${s}"` : `'${s}'`) : s)).join(" ");
  }

  private filters(): string[] {
    return ["--exclude=.git", ...this.excludes.map((e) => `--exclude=${e}`), "--filter=:- .gitignore"];
  }

  /** First use: the shared connection, the remote folder, and its absolute path. */
  private async connect(): Promise<void> {
    mkdirSync(this.runDir, { recursive: true, mode: 0o700 });
    const dir = shellQuote(this.remoteDir);
    const result = await runCommand(this.ssh, [...this.sshOptions(), this.host, `mkdir -p ${dir} && cd ${dir} && pwd -P`], { timeoutMs: 60_000 });
    const abs = result.stdout.trim().split("\n").at(-1)?.trim();
    if (result.code !== 0 || !abs?.startsWith("/")) {
      throw new Error(`Could not reach ${this.host} over ssh, so the command was not run: ${result.stderr.trim() || `exit code ${result.code}`}`);
    }
    this.remoteAbs = abs;
  }

  private remoteCwd(cwd: string): string {
    const root = this.remoteAbs ?? this.remoteDir;
    const p = cwd.replace(/\/+$/, "") || "/";
    for (const base of [this.workspace, this.realWorkspace]) {
      if (p === base) return root;
      if (p.startsWith(`${base}/`)) return root + p.slice(base.length);
    }
    return root;
  }

  private async push(): Promise<void> {
    this.pushStart = Date.now();
    this.manifest = await this.listLocal();
    const result = await runCommand(this.rsync, ["-az", "--delete", ...this.filters(), "-e", this.rsyncShell(), `${this.workspace}/`, `${this.host}:${this.remoteDir}/`], {
      timeoutMs: 30 * 60_000,
    });
    if (result.code !== 0) {
      throw new Error(`Could not copy the workspace to ${this.host}, so the command was not run: ${result.stderr.trim() || `rsync exit code ${result.code}`}`);
    }
  }

  /** The local files rsync would send, with sizes, through the same filters. */
  private async listLocal(): Promise<Manifest> {
    const manifest: Manifest = new Map();
    const nowhere = join(tmpdir(), `fry-none-${randomUUID()}`);
    const result = await runCommand(this.rsync, ["-rn", "--out-format=%l\t%n", ...this.filters(), `${this.workspace}/`, `${nowhere}/`], { timeoutMs: 10 * 60_000 });
    if (result.code !== 0) return manifest;
    for (const line of result.stdout.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab < 0) continue;
      const name = line.slice(tab + 1);
      if (!name || name.endsWith("/")) continue;
      manifest.set(name, Number(line.slice(0, tab)));
    }
    return manifest;
  }

  private async pull(): Promise<string[]> {
    this.remoteDirty = false;
    const notes: string[] = [];
    const source = `${this.host}:${this.remoteDir}/`;
    const copy = await runCommand(this.rsync, ["-az", "--update", "--safe-links", ...this.filters(), "-e", this.rsyncShell(), source, `${this.workspace}/`], { timeoutMs: 30 * 60_000 });
    if (copy.code !== 0) {
      const apples = /openrsync/i.test((await runCommand(this.rsync, ["--version"], { timeoutMs: 5000 })).stdout);
      notes.push(`Could not copy changes back from ${this.host}: ${copy.stderr.trim() || `rsync exit code ${copy.code}`}${apples ? "\nThis is the rsync that comes with macOS, which cannot read all of Fry's filter rules. Install the usual one: brew install rsync" : ""}`);
      return notes;
    }
    const dry = await runCommand(this.rsync, ["-an", "--delete", "--out-format=%i %n", ...this.filters(), "-e", this.rsyncShell(), source, `${this.workspace}/`], {
      timeoutMs: 30 * 60_000,
    });
    if (dry.code !== 0) return notes;
    const files: string[] = [];
    const dirs: string[] = [];
    for (const line of dry.stdout.split("\n")) {
      // "%i" is 11 characters ("*deleting  "), then a space, then the name.
      if (!line.startsWith("*deleting")) continue;
      const name = line.slice(12);
      if (!name || name.startsWith("/") || name.split("/").includes("..")) continue;
      (name.endsWith("/") ? dirs : files).push(name);
    }
    const kept: string[] = [];
    for (const name of files) {
      const path = join(this.workspace, name);
      if (this.unchangedSincePush(name, path)) {
        try {
          unlinkSync(path);
        } catch {
          // already gone
        }
      } else kept.push(name);
    }
    // Deepest first; a folder still holding something stays.
    for (const name of dirs.sort((a, b) => b.length - a.length)) {
      const path = join(this.workspace, name);
      try {
        if (readdirSync(path).length === 0) rmdirSync(path);
      } catch {
        // not empty or gone
      }
    }
    if (kept.length > 0) {
      const list = kept.slice(0, 10).join(", ") + (kept.length > 10 ? ` and ${kept.length - 10} more` : "");
      notes.push(`Kept locally, though deleted on ${this.host}, because they changed here since the command started: ${list}.`);
    }
    return notes;
  }

  private unchangedSincePush(name: string, path: string): boolean {
    const size = this.manifest?.get(name);
    if (size === undefined) return false;
    try {
      const stat = lstatSync(path);
      return (stat.isFile() || stat.isSymbolicLink()) && stat.size === size && stat.mtimeMs < this.pushStart;
    } catch {
      return false;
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
