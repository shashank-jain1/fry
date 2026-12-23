import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** A recorded state of the workspace. `id` is a commit in the shadow repository. */
export interface Checkpoint {
  id: string;
  label: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

export interface FileChange {
  /** Relative to the workspace, with `/` separators. */
  path: string;
  status: "added" | "modified" | "deleted";
}

export type CheckpointAvailability = { ok: true } | { ok: false; reason: string };

export interface CheckpointsOptions {
  /** The folder to record. */
  workspace: string;
  /** Where shadow repositories live (inside Fry's data folder). One subfolder per workspace. */
  storeDir: string;
  /** Checkpoints turn themselves off above this many files, after ignore rules. Default 50,000. */
  maxFiles?: number;
  /** Files larger than this are never recorded and never touched by a restore. Default 10 MB. */
  maxFileBytes?: number;
}

export interface RestoreResult {
  /** The state just before the restore. Restoring to it undoes the restore. */
  before: Checkpoint;
  /** What the restore did to the workspace: `deleted` files were removed, the others written. */
  changed: FileChange[];
  /**
   * Files that differ but were left alone: oversized now or when the checkpoint was taken,
   * or blocked by a folder or file the checkpoint does not know about (for example an ignored one).
   */
  skipped: string[];
}

export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckpointError";
  }
}

const REF = "refs/fry/head";
const GITLINK = "160000";
const MAX_BUFFER = 256 * 1024 * 1024;
const LOCK_RETRIES = 5;
/** An `index.lock` older than this was left behind by a process that died. */
const STALE_LOCK_MS = 60_000;
/** One record per commit: hash, tree, message. Records end with NUL (`-z`). */
const LOG_FORMAT = "--format=%H%x1f%T%x1f%B";

/** Settings passed on every call, so nothing depends on the shadow repository's config file. */
const CONFIG = [
  "core.bare=false",
  "core.hooksPath=/dev/null",
  "core.autocrlf=false",
  "core.fsmonitor=false",
  "core.quotepath=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "commit.gpgsign=false",
  "user.name=fry",
  "user.email=fry@localhost",
  "advice.addEmbeddedRepo=false",
].flatMap((setting) => ["-c", setting]);

/**
 * `info/attributes` in the shadow repository beats every `.gitattributes` in the workspace.
 * It switches off all conversions, so a file comes back byte for byte as it was recorded
 * (no line-ending changes, no filters such as LFS, no keyword expansion).
 */
const ATTRIBUTES = "* -text -filter -ident -working-tree-encoding\n";

/** A checkpoint plus what the next operation needs to know about it. */
interface Entry extends Checkpoint {
  tree: string;
  /** Oversized files that existed when it was taken, sorted. Their content is not in the tree. */
  skipped: string[];
}

interface GitOptions {
  /** Written to the command's standard input. */
  input?: string;
  /** Exit codes that are not failures. The output so far is returned. */
  allow?: number[];
  /** Treat path arguments literally (no globbing, no pathspec magic). */
  literal?: boolean;
}

/**
 * Records the state of a workspace folder in a shadow git repository, so that everything the
 * agent did to the files (edits and shell commands alike) can be undone.
 *
 * The shadow repository lives in `storeDir`, keyed by the workspace path, and uses the workspace
 * as its work tree. Every git call names both explicitly and ignores the user's and the system's
 * git config, so the project's own `.git`, index, hooks and config are never read or written.
 *
 * What is recorded: every file not matched by a `.gitignore` in the workspace. Left out, and
 * never touched by a restore:
 * - ignored files. Besides the `.gitignore` files, the user's personal ignore file in its
 *   default place (`~/.config/git/ignore`) counts, because git reads it without any config.
 *   The project's `.git/info/exclude` and a `core.excludesFile` set in the user's config do not;
 * - files larger than `maxFileBytes`. They are looked for among the new and changed files before
 *   every snapshot, kept out of `git add` with exclude pathspecs, and listed in the checkpoint's
 *   commit message, so a restore knows to leave them alone even if they are small again by then;
 * - nested git repositories (any folder with its own `.git`, submodules included). Git would
 *   store only a link to their current commit, or fail if they have none, so they are excluded
 *   in the same way. Their files are not recorded and not restored.
 *
 * A file that was recorded stays recorded if a `.gitignore` starts to match it later.
 * Symlinks are recorded as symlinks, and the executable bit is recorded and restored.
 * File names must be valid UTF-8.
 *
 * Checkpoints form one chain of commits under `refs/fry/head`. Nothing is ever pruned.
 * All operations on one instance run one after another. Several processes may use the same
 * workspace: they share the chain and wait for each other's index lock, nothing more.
 */
export class Checkpoints {
  private readonly root: string;
  private readonly gitDir: string;
  private readonly storeDir: string;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly env = gitEnv();

  private availability: Promise<CheckpointAvailability> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  /** The checkpoint the shadow index matched after the last snapshot. Lets an unchanged snapshot be one git call. */
  private current: Entry | undefined;
  /** The checkpoint last restored to. The next snapshot returns it if nothing changed since. */
  private restored: Entry | undefined;
  /** Identity of the shadow index file when `current` and `restored` were set. */
  private stamp: string | undefined;

  constructor(options: CheckpointsOptions) {
    this.root = realpathOr(options.workspace);
    this.storeDir = options.storeDir;
    this.gitDir = join(options.storeDir, createHash("sha256").update(this.root).digest("hex").slice(0, 16));
    this.maxFiles = options.maxFiles ?? 50_000;
    this.maxFileBytes = options.maxFileBytes ?? 10 * 1024 * 1024;
  }

  /** Whether checkpoints can be used for this workspace. Worked out once. */
  available(): Promise<CheckpointAvailability> {
    return (this.availability ??= this.check());
  }

  /**
   * Record the current state. Returns the previous checkpoint, without creating anything, when
   * nothing changed since. Returns undefined when checkpoints are not available.
   */
  snapshot(label: string): Promise<Checkpoint | undefined> {
    return this.enqueue(async () => {
      if (!(await this.available()).ok) return undefined;
      return publish(await this.take(label));
    });
  }

  /** What changed going from checkpoint `from` to checkpoint `to` (default: the workspace as it is now). */
  diff(from: string, to?: string): Promise<FileChange[]> {
    return this.enqueue(async () => {
      await this.require();
      const a = await this.load(from);
      const b = to === undefined ? await this.take("diff") : await this.load(to);
      return (await this.changes(a, b)).changed;
    });
  }

  /** Lines added and removed in each file, going from checkpoint `from` to the workspace as it is now. */
  stat(from: string): Promise<(FileChange & { added: number; removed: number })[]> {
    return this.enqueue(async () => {
      await this.require();
      const a = await this.load(from);
      const b = await this.take("after step");
      const { changed } = await this.changes(a, b);
      if (changed.length === 0) return [];
      const lines = new Map<string, [number, number]>();
      for (const row of nulSplit(await this.git(["diff-tree", "-r", "-z", "--no-renames", "--numstat", a.id, b.id]))) {
        const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
        if (m) lines.set(m[3]!, [Number(m[1]) || 0, Number(m[2]) || 0]);
      }
      return changed.map((c) => ({ ...c, added: lines.get(c.path)?.[0] ?? 0, removed: lines.get(c.path)?.[1] ?? 0 }));
    });
  }

  /** The change from checkpoint `from` to now as a patch, cut at `maxChars`. */
  patch(from: string, maxChars: number): Promise<string> {
    return this.enqueue(async () => {
      await this.require();
      const a = await this.load(from);
      const b = await this.take("after step");
      const text = await this.git(["diff-tree", "-r", "-p", "--no-renames", "--no-ext-diff", a.id, b.id]);
      return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters; read the files)` : text;
    });
  }

  /** A file as it was at a checkpoint. Undefined when it was not there. */
  fileAt(id: string, path: string): Promise<string | undefined> {
    return this.enqueue(async () => {
      await this.require();
      const entry = await this.find(id);
      if (!entry) return undefined;
      const known = nulSplit(await this.git(["ls-tree", "-z", "--name-only", entry.id, "--", path], { literal: true }));
      return known.includes(path) ? this.git(["cat-file", "blob", `${entry.id}:${path}`]) : undefined;
    });
  }

  /**
   * Make the workspace match checkpoint `id`. Only files that differ are touched: files created
   * since are removed (and folders left empty with them), changed and deleted ones are written
   * from the checkpoint. The current state is recorded first, so the restore can be undone.
   */
  restore(id: string): Promise<RestoreResult> {
    return this.enqueue(async () => {
      await this.require();
      const target = await this.load(id);
      const before = await this.take("before restore");
      const { changed, skipped } = await this.changes(before, target);
      this.current = undefined;

      const left = new Set<string>();
      const removed: string[] = [];
      for (const change of changed) {
        if (change.status !== "deleted") continue;
        if (this.removeFile(change.path)) removed.push(change.path);
        else left.add(change.path);
      }
      if (removed.length > 0) await this.git(["update-index", "--force-remove", "-z", "--stdin"], { input: nulJoin(removed) });

      // `git checkout` would delete whatever is in the way of a file it writes, ignored files
      // included. Anything in the way that the deletions above did not clear is not ours to remove.
      const written: string[] = [];
      const parents = new Map<string, boolean>();
      for (const change of changed) {
        if (change.status === "deleted") continue;
        if (this.blocked(change.path, parents)) left.add(change.path);
        else written.push(change.path);
      }
      if (written.length > 0) {
        // Writes the files with the checkpoint's content and mode, and updates the shadow index
        // for exactly these paths, so the index matches the workspace again afterwards.
        await this.git(["checkout", target.id, "--pathspec-from-file=-", "--pathspec-file-nul"], {
          input: nulJoin(written),
          literal: true,
        });
      }

      this.restored = target;
      this.stamp = this.indexStamp();
      return {
        before: publish(before),
        changed: changed.filter((change) => !left.has(change.path)),
        skipped: [...skipped, ...left].sort(),
      };
    });
  }

  /** All checkpoints of this workspace, newest first. */
  list(): Promise<Checkpoint[]> {
    return this.enqueue(async () => {
      if (!(await this.available()).ok) return [];
      const out = await this.git(["log", "-z", LOG_FORMAT, REF, "--"], { allow: [128] });
      return parseLog(out).map(publish);
    });
  }

  /**
   * Write a checkpoint's files into another, empty folder, leaving the workspace and the
   * shadow index alone. Replay uses it to start from a session's first state (Phase 6 §3.4).
   */
  exportTo(id: string, dir: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!(await this.available()).ok) return false;
      const target = await this.find(id);
      if (!target) return false;
      mkdirSync(dir, { recursive: true });
      const index = join(dir, `.fry-export-index-${process.pid}`);
      await execFileAsync("git", ["--git-dir", this.gitDir, "--work-tree", dir, ...CONFIG, "checkout", target.id, "--", "."], {
        cwd: dir,
        env: { ...this.env, GIT_INDEX_FILE: index },
        maxBuffer: MAX_BUFFER,
      });
      rmSync(index, { force: true });
      return true;
    });
  }

  has(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!(await this.available()).ok) return false;
      return (await this.find(id)) !== undefined;
    });
  }

  // ---- availability ----

  private async check(): Promise<CheckpointAvailability> {
    const off = (reason: string): CheckpointAvailability => ({ ok: false, reason });
    if (!isDirectory(this.root)) return off(`${this.root} is not a folder.`);
    if (this.root === parse(this.root).root) return off("The workspace is the root of the file system.");
    const home = realpathOr(homedir());
    if (home === this.root) return off("The workspace is the home folder.");
    if (home.startsWith(this.root + sep)) return off("The workspace contains the home folder.");
    try {
      await execFileAsync("git", ["--version"], { env: this.env });
    } catch {
      return off("git is not installed.");
    }
    try {
      await this.init();
      const files = await this.countFiles(this.maxFiles);
      if (files > this.maxFiles) return off(`The workspace has more than ${this.maxFiles} files.`);
    } catch (err) {
      return off(err instanceof Error ? err.message : String(err));
    }
    return { ok: true };
  }

  private async require(): Promise<void> {
    const availability = await this.available();
    if (!availability.ok) throw new CheckpointError(`Checkpoints are off: ${availability.reason}`);
  }

  /** Create the shadow repository if it is not there yet. */
  private async init(): Promise<void> {
    mkdirSync(this.storeDir, { recursive: true });
    if (!existsSync(join(this.gitDir, "HEAD"))) {
      // No template: no sample hooks, no default excludes.
      await execFileAsync("git", ["init", "--quiet", "--bare", "--template=", this.gitDir], { env: this.env });
    }
    mkdirSync(join(this.gitDir, "info"), { recursive: true });
    writeIfDifferent(join(this.gitDir, "info", "attributes"), ATTRIBUTES);
    // For people looking at the store: which folder this repository belongs to.
    writeIfDifferent(join(this.gitDir, "fry-workspace"), `${this.root}\n`);
  }

  /** Count the files git would record, giving up once there are more than `limit`. */
  private countFiles(limit: number): Promise<number> {
    return new Promise((done, fail) => {
      let count = 0;
      const child = execFile(
        "git",
        [...this.prefix(), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: this.root, env: this.env, maxBuffer: MAX_BUFFER, encoding: "buffer" },
        (err, _stdout, stderr) => {
          if (count > limit || !err) done(count);
          else fail(new CheckpointError(`git ls-files failed: ${stderr.toString().trim() || err.message}`));
        },
      );
      child.stdout?.on("data", (chunk: Buffer) => {
        for (const byte of chunk) if (byte === 0) count++;
        if (count > limit) child.kill();
      });
    });
  }

  // ---- snapshots ----

  private async take(label: string): Promise<Entry> {
    // Another process using the same workspace may have moved the shadow index. What this
    // instance remembers is only good while the index file is the one it left behind.
    if (this.indexStamp() !== this.stamp) {
      this.current = undefined;
      this.restored = undefined;
    }

    const scan = await this.scan();
    if (this.current && !scan.dirty && sameList(scan.skipped, this.current.skipped)) return this.current;

    // A recorded file that has grown past the limit leaves the index, and so does anything
    // recorded below its path from when that was a folder. `git add` will not look there again
    // because of the exclude. Nothing in the workspace is touched (`--cached`).
    if (scan.skipped.length > 0) {
      const args = ["rm", "-r", "--force", "--quiet", "--cached", "--ignore-unmatch"];
      await this.git([...args, "--pathspec-from-file=-", "--pathspec-file-nul"], { input: nulJoin(scan.skipped), literal: true });
    }
    const pathspecs = [".", ...[...scan.skipped, ...scan.nested].map((path) => `:(exclude,literal,top)${path}`)];
    // Exit code 1 with --ignore-errors: some file could not be read. It is left out; the rest is recorded.
    await this.git(["add", "--all", "--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      input: nulJoin(pathspecs),
      allow: [1],
    });
    const tree = (await this.git(["write-tree"])).trim();

    const tip = await this.read(REF);
    for (const known of [tip, this.restored]) {
      if (known && known.tree === tree && sameList(known.skipped, scan.skipped)) return this.settle(known);
    }

    const createdAt = Date.now();
    const clean = cleanLabel(label);
    const args = ["commit-tree", tree, "-m", clean, "-m", JSON.stringify({ createdAt, skipped: scan.skipped })];
    if (tip) args.push("-p", tip.id);
    const id = (await this.git(args)).trim();
    await this.git(["update-ref", REF, id]);
    return this.settle({ id, label: clean, createdAt, tree, skipped: scan.skipped });
  }

  private settle(entry: Entry): Entry {
    this.current = entry;
    this.restored = undefined;
    this.stamp = this.indexStamp();
    return entry;
  }

  /**
   * Look at everything that is new or changed since the shadow index was last written:
   * which of it is too large to record, which is a nested repository, and is there anything else.
   */
  private async scan(): Promise<{ skipped: string[]; nested: string[]; dirty: boolean }> {
    const out = await this.git(["ls-files", "-z", "--others", "--modified", "--exclude-standard"]);
    const skipped: string[] = [];
    const nested: string[] = [];
    let dirty = false;
    for (const path of nulSplit(out)) {
      // Git lists an untracked nested repository as its folder, with a trailing slash.
      if (path.endsWith("/")) nested.push(path.slice(0, -1));
      else if (sizeOf(join(this.root, path)) > this.maxFileBytes) skipped.push(path);
      else dirty = true;
    }
    return { skipped: skipped.sort(), nested, dirty };
  }

  // ---- reading the chain ----

  private async load(id: string): Promise<Entry> {
    const entry = await this.find(id);
    if (!entry) throw new CheckpointError(`Unknown checkpoint: ${id}`);
    return entry;
  }

  private async find(id: string): Promise<Entry | undefined> {
    if (!/^[0-9a-f]{7,64}$/.test(id)) return undefined;
    return this.read(`${id}^{commit}`);
  }

  private async read(revision: string): Promise<Entry | undefined> {
    const out = await this.git(["log", "-1", "-z", LOG_FORMAT, revision, "--"], { allow: [128] });
    return parseLog(out)[0];
  }

  /** File changes going from `a` to `b`, without the files whose content one of the two does not have. */
  private async changes(a: Entry, b: Entry): Promise<{ changed: FileChange[]; skipped: string[] }> {
    const changed: FileChange[] = [];
    const skipped: string[] = [];
    if (a.id === b.id) return { changed, skipped };
    const out = await this.git(["diff-tree", "-r", "-z", "--no-renames", "--raw", a.id, b.id]);
    const unknown = new Set([...a.skipped, ...b.skipped]);
    // Pairs of ":oldmode newmode oldhash newhash status" and path.
    const tokens = out.split("\0");
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const [oldMode, newMode, , , letter] = (tokens[i] ?? "").slice(1).split(" ");
      const path = tokens[i + 1] ?? "";
      if (oldMode === GITLINK || newMode === GITLINK) continue;
      if (unknown.has(path)) skipped.push(path);
      else changed.push({ path, status: letter === "A" ? "added" : letter === "D" ? "deleted" : "modified" });
    }
    return { changed, skipped };
  }

  // ---- touching the workspace ----

  /** Remove a file and the folders this leaves empty. False when something that is not a file is there now. */
  private removeFile(path: string): boolean {
    const file = join(this.root, path);
    try {
      unlinkSync(file);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") return false;
    }
    for (let dir = dirname(file); dir.startsWith(this.root + sep); dir = dirname(dir)) {
      try {
        rmdirSync(dir); // fails unless empty
      } catch {
        break;
      }
    }
    return true;
  }

  /**
   * True when writing `path` would mean deleting something that is not recorded:
   * a non-empty folder at the path, or a file where a parent folder should be.
   */
  private blocked(path: string, parents: Map<string, boolean>): boolean {
    const file = join(this.root, path);
    for (let dir = dirname(file); dir.startsWith(this.root + sep); dir = dirname(dir)) {
      let free = parents.get(dir);
      if (free === undefined) {
        free = kindOf(dir) !== "other";
        parents.set(dir, free);
      }
      if (!free) return true;
    }
    if (kindOf(file) !== "folder") return false;
    try {
      rmdirSync(file);
      return false;
    } catch {
      return true;
    }
  }

  // ---- plumbing ----

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private prefix(): string[] {
    return ["--git-dir", this.gitDir, "--work-tree", this.root, ...CONFIG];
  }

  private async git(args: string[], options: GitOptions = {}): Promise<string> {
    const argv = [...this.prefix(), ...(options.literal ? ["--literal-pathspecs"] : []), ...args];
    for (let attempt = 0; ; attempt++) {
      const run = execFileAsync("git", argv, { cwd: this.root, env: this.env, maxBuffer: MAX_BUFFER });
      const stdin = run.child.stdin;
      stdin?.on("error", () => undefined); // the command may exit without reading
      stdin?.end(options.input ?? "");
      try {
        return (await run).stdout;
      } catch (err) {
        const failure = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
        const stderr = typeof failure.stderr === "string" ? failure.stderr : "";
        // Another git process (another Fry on this workspace) holds the index. Wait for it.
        if (stderr.includes("index.lock") && attempt < LOCK_RETRIES) {
          this.dropStaleLock();
          await sleep(50 * (attempt + 1));
          continue;
        }
        if (typeof failure.code === "number" && options.allow?.includes(failure.code)) {
          return typeof failure.stdout === "string" ? failure.stdout : "";
        }
        throw new CheckpointError(`git ${args[0] ?? ""} failed: ${(stderr || failure.message || "").trim()}`);
      }
    }
  }

  private dropStaleLock(): void {
    const lock = join(this.gitDir, "index.lock");
    try {
      if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) unlinkSync(lock);
    } catch {
      // gone already
    }
  }

  private indexStamp(): string {
    try {
      const s = statSync(join(this.gitDir, "index"), { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}`;
    } catch {
      return "none";
    }
  }
}

/** The environment for git: the caller's, minus anything that could point git at another repository or config. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!key.startsWith("GIT_")) env[key] = value;
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.LC_ALL = "C";
  return env;
}

function publish(entry: Entry): Checkpoint {
  return { id: entry.id, label: entry.label, createdAt: entry.createdAt };
}

/** The commit message is the label, a blank line, then one line of JSON with the rest. */
function parseLog(out: string): Entry[] {
  const entries: Entry[] = [];
  for (const record of nulSplit(out)) {
    const [id, tree, message] = record.split("\x1f");
    if (!id || !tree || message === undefined) continue;
    const gap = message.indexOf("\n\n");
    const label = (gap === -1 ? message : message.slice(0, gap)).trim();
    let createdAt = 0;
    let skipped: string[] = [];
    try {
      const meta = JSON.parse(gap === -1 ? "{}" : message.slice(gap + 2)) as { createdAt?: unknown; skipped?: unknown };
      if (typeof meta.createdAt === "number") createdAt = meta.createdAt;
      if (Array.isArray(meta.skipped)) skipped = meta.skipped.filter((p): p is string => typeof p === "string");
    } catch {
      // a commit this code did not write; treat it as a plain checkpoint
    }
    entries.push({ id, tree, label, createdAt, skipped });
  }
  return entries;
}

/** One line, no control characters, not empty. */
function cleanLabel(label: string): string {
  return label.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200) || "checkpoint";
}

function nulSplit(out: string): string[] {
  return out.split("\0").filter((part) => part.length > 0);
}

function nulJoin(parts: string[]): string {
  return parts.map((part) => `${part}\0`).join("");
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Size of the file itself (a symlink is not followed); 0 when it is gone. */
function sizeOf(path: string): number {
  try {
    // A folder has a size of its own on most disks, which says nothing about what is in it.
    const s = lstatSync(path);
    return s.isDirectory() ? 0 : s.size;
  } catch {
    return 0;
  }
}

function kindOf(path: string): "missing" | "folder" | "other" {
  try {
    return lstatSync(path).isDirectory() ? "folder" : "other";
  } catch {
    return "missing";
  }
}

function writeIfDifferent(path: string, content: string): void {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    // not there yet
  }
  writeFileSync(path, content);
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
