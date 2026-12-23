import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { onWindows } from "../windows.js";
import { GIT_ENV, git, GitError, gitRoot, removeWorktree, serial, slug, worktreesDir } from "../worktree.js";

/**
 * A helper's own copy of the project (Phase 14 §4): a git worktree that starts from the folder as
 * it is now, uncommitted changes and new files included. The user's branch, index and history are
 * never touched: Fry's commits are on the helper's branch only, and work comes back as plain
 * changes to files, merged three ways, or not at all.
 */
export interface Copy {
  /** The top of the user's checkout. */
  repo: string;
  /** The top of the copy. */
  path: string;
  /** The folder in it that matches the one Fry works in. */
  cwd: string;
  branch: string;
  /** The state of the user's folder this work builds on, as a commit. */
  base: string;
  /** The folder Fry works in, from `repo`: "" for the top. */
  folder: string;
  /** Installed packages can be used from the copy. */
  packages: boolean;
}

export interface CopyChange {
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

/** Who Fry's own commits are by: they never reach the user's history. */
const AS_FRY = ["-c", "user.name=fry", "-c", "user.email=fry@localhost", "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${onWindows ? "NUL" : "/dev/null"}`];
/** New files larger than this stay out of the copy. */
const MAX_NEW_FILE = 10 * 1024 * 1024;
const MAX_PACKAGE_DIRS = 300;
export const MARKER = "<<<<<<< the user's folder";

/** Run git with an index file of its own, so that the user's is not touched. */
async function withIndex<T>(fn: (run: (cwd: string, args: string[], input?: string) => Promise<string>, file: string) => Promise<T>): Promise<T> {
  const file = join(tmpdir(), `fry-index-${randomUUID()}`);
  try {
    return await fn((cwd, args, input) => git(cwd, args, { env: { GIT_INDEX_FILE: file }, ...(input !== undefined ? { input } : {}) }), file);
  } finally {
    rmSync(file, { force: true });
    rmSync(`${file}.lock`, { force: true });
  }
}

const nul = (out: string): string[] => out.split("\0").filter(Boolean);

/** The folder as it is now, as a commit nobody's branch points to. */
export async function snapshotFolder(repo: string, parent: string): Promise<string> {
  return withIndex(async (run, file) => {
    // The user's index knows which files are unchanged: starting from it saves reading them all.
    const own = resolve(repo, (await git(repo, ["rev-parse", "--git-path", "index"])).trim());
    if (existsSync(own)) copyFileSync(own, file);
    const out: string[] = [];
    for (const path of nul(await run(repo, ["ls-files", "-z", "--others", "--exclude-standard"]))) {
      // A repository inside this one is listed as its folder.
      if (path.endsWith("/")) out.push(path.slice(0, -1));
      else if (sizeOf(join(repo, path)) > MAX_NEW_FILE) out.push(path);
    }
    await run(repo, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], [".", ...out.map((p) => `:(exclude,literal,top)${p}`)].join("\0"));
    const tree = (await run(repo, ["write-tree"])).trim();
    return commitTree(repo, tree, parent, "your folder as it was");
  });
}

async function commitTree(repo: string, tree: string, parent: string, message: string): Promise<string> {
  return (await git(repo, [...AS_FRY, "commit-tree", tree, "-p", parent, "-m", message])).trim();
}

const treeOf = async (repo: string, commit: string) => (await git(repo, ["rev-parse", `${commit}^{tree}`])).trim();

function sizeOf(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

export interface CopyFor {
  /** The folder Fry works in. */
  cwd: string;
  dataDir: string;
  run: string;
  id: string;
}

/** Where a helper's copy is, and what its branch is called. */
async function placeOf(opts: CopyFor): Promise<{ repo: string; rel: string; branch: string; path: string }> {
  const top = resolve(await gitRoot(opts.cwd));
  // Native: Windows has a short form of long names (RUNNER~1), and git gives the long one.
  const rel = relative(realpathSync.native(top), realpathSync.native(opts.cwd));
  const name = [slug(opts.run, 24), slug(opts.id)];
  return { repo: sameNames(top, opts.cwd, rel), rel, branch: `fry/${name.join("/")}`, path: join(worktreesDir(opts.dataDir, top), name.join("-")) };
}

/**
 * Make a copy of the folder as it is now. Throws when this is no git project, or one without a commit,
 * and when `signal` stops it before anything was made.
 */
export async function openCopy(opts: CopyFor & { signal?: AbortSignal }): Promise<Copy> {
  const { repo, rel, branch, path } = await placeOf(opts);
  const head = (await git(repo, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const base = await snapshotFolder(repo, head);
  await serial(repo, async () => {
    // Whoever removes this copy waits for its turn too, so nothing appears after that.
    if (opts.signal?.aborted) throw new Error("It was stopped before it began.");
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) await removeWorktree({ repo, path, branch, base, task: opts.id }, {}, true);
    await git(repo, ["worktree", "add", "-q", "-B", branch, path, base]);
  });
  const packages = linkPackages(repo, path, nul(await git(repo, ["ls-files", "-z", "--", "package.json", "*/package.json"])));
  return { repo, path, cwd: join(path, rel), folder: rel.split(sep).join("/"), branch, base, packages };
}

/** The top of the checkout in the names the session uses, so that what a helper changed is known to be in its folder. */
function sameNames(top: string, cwd: string, rel: string): string {
  if (!onWindows) return top;
  const mine = resolve(cwd, ...rel.split(sep).filter(Boolean).map(() => ".."));
  try {
    return realpathSync.native(mine) === realpathSync.native(top) ? mine : top;
  } catch {
    return top;
  }
}

/** Bring back a copy whose folder was put away. Its work is on the branch. */
export async function reopenCopy(copy: Copy): Promise<Copy> {
  if (!existsSync(copy.path)) {
    await serial(copy.repo, async () => {
      await git(copy.repo, ["worktree", "prune"]);
      await git(copy.repo, ["worktree", "add", "-q", copy.path, copy.branch]);
    });
    linkPackages(copy.repo, copy.path, nul(await git(copy.repo, ["ls-files", "-z", "--", "package.json", "*/package.json"])));
  }
  return copy;
}

/**
 * Remove a copy the log says nothing of: Fry was closed after making it, before noting it. True when
 * there was one.
 */
export async function clearCopy(opts: CopyFor): Promise<boolean> {
  const { repo, branch, path } = await placeOf(opts);
  return serial(repo, async () => {
    const made = existsSync(path) || (await hasBranch(repo, branch));
    if (made) await removeWorktree({ repo, path, branch, base: "", task: opts.id }, { deleteBranch: true }, true);
    return made;
  });
}

function hasBranch(repo: string, branch: string): Promise<boolean> {
  return git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
}

/** Put the folder away. The branch goes too when nothing on it is still wanted. */
export async function closeCopy(copy: Copy, opts: { deleteBranch: boolean }): Promise<void> {
  await removeWorktree({ repo: copy.repo, path: copy.path, branch: copy.branch, base: copy.base, task: basename(copy.path) }, opts);
}

/**
 * Let the copy use the packages installed in the user's folder. `node_modules` is a real folder with a
 * link for each package, so that tools' caches stay in the copy, and links between the project's own
 * packages lead to the copy's code, not to the user's. Not on Windows, where deleting a folder can
 * reach through such links.
 */
function linkPackages(repo: string, path: string, manifests: readonly string[]): boolean {
  const dirs = [...new Set(["", ...manifests.map((m) => dirname(m)).map((d) => (d === "." ? "" : d))])].slice(0, MAX_PACKAGE_DIRS);
  const installed = dirs.filter((d) => existsSync(join(repo, d, "node_modules")));
  if (installed.length === 0) return manifests.length === 0;
  if (onWindows) return false;
  const root = realpathSync(repo);
  const mirror = (from: string, to: string, inner = false): void => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      const source = join(from, name);
      const target = join(to, name);
      if (existsSync(target)) continue;
      if (!inner && (name.startsWith("@") || name === ".bin")) {
        mirror(source, target, true);
        continue;
      }
      if (name.startsWith(".") && name !== ".pnpm" && !inner) continue;
      let real: string;
      try {
        real = realpathSync(source);
      } catch {
        continue;
      }
      const rel = relative(root, real);
      const own = !rel.startsWith("..") && !isAbsolute(rel) && !rel.split(sep).includes("node_modules");
      symlinkSync(own ? join(path, rel) : source, target);
    }
  };
  for (const d of installed) {
    if (!existsSync(join(path, d))) continue;
    try {
      mirror(join(repo, d, "node_modules"), join(path, d, "node_modules"));
    } catch {
      return false;
    }
  }
  return true;
}

/** Put everything the helper did on its branch, and list it. */
export async function commitWork(copy: Copy, message: string): Promise<string> {
  await serial(copy.repo, async () => {
    await git(copy.path, ["add", "-A", "--", "."]);
    const clean = await git(copy.path, ["diff", "--cached", "--quiet"]).then(() => true, () => false);
    if (!clean) await git(copy.path, [...AS_FRY, "commit", "--no-verify", "-q", "-m", `fry helper: ${message.replace(/\s+/g, " ").trim()}`.slice(0, 200)]);
  });
  return (await git(copy.path, ["rev-parse", "HEAD"])).trim();
}

/** What the helper's branch changes. */
export async function copyChanges(copy: Copy): Promise<CopyChange[]> {
  const range = [copy.base, copy.branch];
  const lines = new Map<string, [number, number]>();
  for (const row of nul(await git(copy.repo, ["diff-tree", "-r", "-z", "--no-renames", "--numstat", ...range]))) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
    if (m) lines.set(m[3]!, [Number(m[1]) || 0, Number(m[2]) || 0]);
  }
  return (await changesBetween(copy.repo, copy.base, copy.branch)).map(({ path, from, to }) => ({
    path,
    status: from.mode === NONE ? "added" : to.mode === NONE ? "deleted" : "modified",
    added: lines.get(path)?.[0] ?? 0,
    removed: lines.get(path)?.[1] ?? 0,
  }));
}

export async function copyPatch(copy: Copy, maxChars: number): Promise<string> {
  const text = await git(copy.repo, ["diff-tree", "-r", "-p", "--no-renames", "--no-ext-diff", "--no-commit-id", copy.base, copy.branch]);
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters)` : text;
}

const NONE = "000000";
const GITLINK = "160000";
interface Blob {
  mode: string;
  hash: string;
}
interface Change {
  path: string;
  from: Blob;
  to: Blob;
}

async function changesBetween(repo: string, a: string, b: string): Promise<Change[]> {
  const tokens = (await git(repo, ["diff-tree", "-r", "-z", "--no-renames", "--raw", a, b])).split("\0");
  const out: Change[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const [oldMode, newMode, oldHash, newHash] = (tokens[i] ?? "").slice(1).split(" ");
    if (!oldMode || !newMode || oldMode === GITLINK || newMode === GITLINK) continue;
    out.push({ path: tokens[i + 1] ?? "", from: { mode: oldMode, hash: oldHash ?? "" }, to: { mode: newMode, hash: newHash ?? "" } });
  }
  return out;
}

export interface Merged {
  /** The user's folder with the helper's work in it, as a tree. With conflicts, those files hold both sides. */
  tree: string;
  /** The user's folder as it is now, as a commit. */
  now: string;
  /** What the helper's work does to the folder as it is now. */
  write: string[];
  remove: string[];
  conflicts: string[];
  /** The folder is as it was when the copy was made, or last brought up to date. */
  unchanged: boolean;
  /** When the folder was read, and which of the files to write were there. */
  at: number;
  there: ReadonlySet<string>;
}

/** Work out, without writing anything, what the folder looks like with the helper's work in it. */
export async function mergeWork(copy: Copy): Promise<Merged> {
  const { repo } = copy;
  const at = Date.now();
  const now = await snapshotFolder(repo, copy.base);
  const unchanged = (await treeOf(repo, now)) === (await treeOf(repo, copy.base));
  const theirs = await changesBetween(repo, copy.base, copy.branch);
  const ours = new Map((await changesBetween(repo, copy.base, now)).map((c) => [c.path, c.to]));
  const conflicts: string[] = [];
  const result: { path: string; to: Blob }[] = [];
  const there = new Set<string>();
  for (const { path, from, to } of theirs) {
    const cur = ours.get(path);
    if ((cur ?? from).mode !== NONE) there.add(path);
    if (cur && cur.hash === to.hash && cur.mode === to.mode) continue;
    if (!cur) {
      // Not in the way of something git does not know, such as an ignored file.
      if (from.mode === NONE && !free(repo, path)) conflicts.push(path);
      else result.push({ path, to });
      continue;
    }
    const plain = [from.mode, cur.mode, to.mode].every((m) => m.startsWith("100"));
    const text = plain ? await mergeText(repo, cur.hash, from.hash, to.hash) : undefined;
    if (!text || text.conflict) conflicts.push(path);
    // Where both sides cannot be shown in one file, the copy keeps the helper's.
    result.push({ path, to: text ? { mode: to.mode, hash: text.hash } : to });
  }
  const tree = await withIndex(async (run) => {
    await run(repo, ["read-tree", now]);
    if (result.length > 0) await run(repo, ["update-index", "-z", "--index-info"], result.map((r) => `${r.to.mode} ${r.to.hash}\t${r.path}`).join("\0") + "\0");
    return (await run(repo, ["write-tree"])).trim();
  });
  return { tree, now, write: result.filter((r) => r.to.mode !== NONE).map((r) => r.path), remove: result.filter((r) => r.to.mode === NONE).map((r) => r.path), conflicts, unchanged, at, there };
}

/** Whether a new file can be put at `path` without replacing anything. */
function free(repo: string, path: string): boolean {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(join(repo, ...parts.slice(0, i)));
    } catch {
      return true;
    }
    if (i === parts.length || !stat.isDirectory()) return false;
  }
  return true;
}

/** Merge three versions of a file. Undefined when it is not text. */
async function mergeText(repo: string, ours: string, base: string, theirs: string): Promise<{ hash: string; conflict: boolean } | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "fry-merge-"));
  try {
    for (const [name, hash] of [["ours", ours], ["base", base], ["theirs", theirs]] as const) writeFileSync(join(dir, name), await blob(repo, hash));
    // Exit code: the number of conflicts, or more than 127 when it cannot merge (binary files).
    const code = await new Promise<number>((done) => {
      execFile("git", ["merge-file", "-L", MARKER.slice(8), "-L", "before", "-L", "the helper", "ours", "base", "theirs"], { cwd: dir, env: { ...process.env, ...GIT_ENV } }, (error) => done(error ? (typeof error.code === "number" ? error.code : 255) : 0));
    });
    if (code > 127) return undefined;
    return { hash: (await git(repo, ["hash-object", "-w", "--no-filters", join(dir, "ours")])).trim(), conflict: code > 0 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function blob(repo: string, hash: string): Promise<Buffer> {
  return new Promise((done, fail) => {
    execFile("git", ["cat-file", "blob", hash], { cwd: repo, env: { ...process.env, ...GIT_ENV }, maxBuffer: 256 * 1024 * 1024, encoding: "buffer" }, (error, out) => (error ? fail(new GitError(`git cat-file failed: ${error.message}`, "")) : done(out)));
  });
}

/**
 * Bring the user's newer changes into the copy, so that the checks run on what the folder would become.
 * Files that both changed in the same place hold both versions, between markers.
 */
export async function catchUp(copy: Copy, merged: Merged): Promise<void> {
  const commit = await commitTree(copy.repo, merged.tree, merged.now, "with your newer changes");
  await git(copy.path, ["reset", "-q", "--hard", commit]);
  copy.base = merged.now;
}

/** Look at the code as it was before the helper changed it, then put its work back. */
export async function atBase<T>(copy: Copy, fn: () => Promise<T>): Promise<T> {
  const mine = (await git(copy.path, ["rev-parse", "HEAD"])).trim();
  await git(copy.path, ["reset", "-q", "--hard", copy.base]);
  try {
    return await fn();
  } finally {
    await git(copy.path, ["reset", "-q", "--hard", mine]);
  }
}

/** How coarse a file's times may be, in ms. */
const TICK_MS = 20;

/** Whether somebody changed, made or removed the file since the folder was read. */
function touched(file: string, wasThere: boolean, at: number): boolean {
  try {
    const { ctimeMs } = lstatSync(file);
    return !wasThere || ctimeMs >= at - TICK_MS;
  } catch {
    return wasThere;
  }
}

/**
 * Write the merged work into the user's folder. The index and branch stay as they are. False, with
 * nothing written, when one of its files changed since the folder was read: merge again then.
 */
export async function writeWork(copy: Copy, merged: Merged): Promise<boolean> {
  if (merged.conflicts.length > 0) throw new GitError("The work does not fit; nothing was written.", "");
  const { repo } = copy;
  const stage = mkdtempSync(join(tmpdir(), "fry-bring-"));
  try {
    await withIndex(async (run) => {
      await run(repo, ["read-tree", merged.tree]);
      if (merged.write.length > 0) await run(repo, ["checkout-index", "-f", "-z", "--stdin", `--prefix=${stage.split(sep).join("/")}/`], `${merged.write.join("\0")}\0`);
    });
    // From here to the end nothing is waited for, so that no save can come between.
    if ([...merged.write, ...merged.remove].some((p) => touched(join(repo, p), merged.there.has(p), merged.at))) return false;
    for (const path of merged.write) putFile(join(stage, path), join(repo, path));
    for (const path of merged.remove) dropFile(repo, path);
    return true;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function putFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  const stat = lstatSync(from);
  let old: ReturnType<typeof lstatSync> | undefined;
  try {
    old = lstatSync(to);
  } catch {
    // new
  }
  if (stat.isSymbolicLink() || old?.isSymbolicLink()) rmSync(to, { force: true });
  if (stat.isSymbolicLink()) return symlinkSync(readlinkSync(from), to);
  writeFileSync(to, readFileSync(from), { mode: stat.mode });
  // Only what git knows of a mode: whether the file may be run.
  if (old && !onWindows && ((Number(old.mode) ^ stat.mode) & 0o100) !== 0) chmodSync(to, stat.mode & 0o777);
}

function dropFile(repo: string, path: string): void {
  try {
    unlinkSync(join(repo, path));
  } catch {
    return;
  }
  for (let dir = dirname(join(repo, path)); dir.startsWith(repo + sep); dir = dirname(dir)) {
    try {
      rmdirSync(dir); // only when empty
    } catch {
      return;
    }
  }
}

/** Files of the helper that still hold both versions of a place. */
export async function unresolved(copy: Copy): Promise<string[]> {
  const out = await git(copy.repo, ["grep", "-l", "-z", "-F", MARKER, copy.branch, "--"]).catch(() => "");
  return nul(out).map((l) => l.slice(copy.branch.length + 1));
}

export function hasFolder(copy: Copy): boolean {
  try {
    return statSync(copy.path).isDirectory();
  } catch {
    return false;
  }
}
