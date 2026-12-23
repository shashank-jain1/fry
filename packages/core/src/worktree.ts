import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, join, normalize, sep } from "node:path";

/**
 * Git worktrees for manager mode and `worktree: true` workflow steps
 * (docs/phases/phase-4-models-and-agents.md §7.2). Every call is plain git through execFile
 * with an argument list, never a shell string. Worktrees live under Fry's data folder, not
 * inside the repository, so they never show in `git status`.
 */

export interface Worktree {
  /** The main checkout's top-level folder. */
  repo: string;
  /** The worktree's folder: `<dataDir>/worktrees/<repo>/<run>-<task>`. */
  path: string;
  /** `fry/<run>/<task>`. */
  branch: string;
  /** The commit the branch started from (the main checkout's HEAD at creation). */
  base: string;
  task: string;
}

export interface WorktreeDiff {
  /** `git diff --stat` against the base, including new files. Empty when nothing changed. */
  stat: string;
  /** Changed paths, relative to the repository. */
  files: string[];
  /** The full patch, when asked for. */
  patch?: string;
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/** Git without pagers, prompts or colour, and with output in English for matching. */
export const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat", LC_ALL: "C", GIT_EDITOR: "true", GIT_MERGE_AUTOEDIT: "no" };

/** Run git with an argument list; resolves with stdout, rejects with a GitError carrying stderr. */
export function git(cwd: string, args: string[], opts: { env?: Record<string, string>; input?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    // A repository's own config must not run programs through Fry (core.fsmonitor runs on status).
    const child = execFile("git", ["-c", "core.fsmonitor=false", ...args], { cwd, env: { ...process.env, ...GIT_ENV, ...opts.env }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const text = [stdout, stderr].filter((t) => t?.trim()).join("\n").trim() || error.message;
        reject(new GitError(`git ${args[0]} failed: ${text.split("\n").slice(-3).join(" ")}`, text));
      } else resolve(stdout);
    });
    if (opts.input !== undefined) {
      child.stdin?.on("error", () => undefined); // git may exit without reading
      child.stdin?.end(opts.input);
    }
  });
}

async function tryGit(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; err: string }> {
  try {
    return { ok: true, out: await git(cwd, args), err: "" };
  } catch (error) {
    return { ok: false, out: "", err: error instanceof GitError ? error.stderr : String(error) };
  }
}

/** One mutation at a time per repository: git takes locks on refs and worktree metadata. */
const locks = new Map<string, Promise<unknown>>();
export function serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(repo) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(repo, next.catch(() => undefined));
  return next;
}

/** The repository's top-level folder; throws when `cwd` is not in a git repository. */
export async function gitRoot(cwd: string): Promise<string> {
  const r = await tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!r.ok) throw new GitError(`${cwd} is not inside a git repository`, r.err);
  return r.out.trim();
}

/** Uncommitted changes to tracked files in a checkout (untracked files do not count). */
export async function dirtyFiles(repo: string): Promise<string[]> {
  const out = await git(repo, ["status", "--porcelain", "--untracked-files=no"]);
  return out
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => l.slice(3));
}

export async function currentBranch(repo: string): Promise<string | undefined> {
  const r = await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return r.ok ? r.out.trim() : undefined;
}

/** A name safe as a branch component and a folder name. */
export function slug(text: string, max = 40): string {
  const s = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
  return s || "task";
}

export function worktreesDir(dataDir: string, repo: string): string {
  return join(dataDir, "worktrees", basename(repo));
}

export interface CreateWorktreeOptions {
  /** Any folder in the repository. */
  cwd: string;
  dataDir: string;
  /** The run's id (a short form is best: it is part of the branch name). */
  run: string;
  /** The task's id within the run. */
  task: string;
}

/**
 * `git worktree add -b fry/<run>/<task> <dataDir>/worktrees/<repo>/<run>-<task> HEAD`.
 * When the branch already exists (a resumed run), the worktree is attached to it instead.
 */
export async function createWorktree(opts: CreateWorktreeOptions): Promise<Worktree> {
  const repo = await gitRoot(opts.cwd);
  const run = slug(opts.run, 24);
  const task = slug(opts.task);
  const branch = `fry/${run}/${task}`;
  const path = join(worktreesDir(opts.dataDir, repo), `${run}-${task}`);
  return serial(repo, async () => {
    const head = await tryGit(repo, ["rev-parse", "--verify", "HEAD^{commit}"]);
    if (!head.ok) throw new GitError("The repository has no commits yet; make a first commit before delegating.", head.err);
    mkdirSync(worktreesDir(opts.dataDir, repo), { recursive: true });
    const exists = (await tryGit(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
    if (exists) {
      const base = (await tryGit(repo, ["merge-base", "HEAD", branch])).out.trim() || head.out.trim();
      if (!existsSync(path)) {
        await tryGit(repo, ["worktree", "prune"]);
        await git(repo, ["worktree", "add", path, branch]);
      }
      return { repo, path, branch, base, task: opts.task };
    }
    await git(repo, ["worktree", "add", "-b", branch, path, "HEAD"]);
    return { repo, path, branch, base: head.out.trim(), task: opts.task };
  });
}

/** Stage everything in the worktree (new files included) so diffs and commits see it. */
async function stageAll(wt: Worktree): Promise<void> {
  await git(wt.path, ["add", "-A"]);
}

/**
 * What the worker changed against the branch's base: its uncommitted changes and any commits
 * it made itself.
 */
export async function worktreeDiff(wt: Worktree, opts: { patch?: boolean } = {}): Promise<WorktreeDiff> {
  await serial(wt.repo, () => stageAll(wt));
  const stat = (await git(wt.path, ["diff", "--cached", "--stat", wt.base])).trimEnd();
  const files = (await git(wt.path, ["diff", "--cached", "--name-only", "-z", wt.base])).split("\0").filter(Boolean);
  const result: WorktreeDiff = { stat, files };
  if (opts.patch) result.patch = await git(wt.path, ["diff", "--cached", wt.base]);
  return result;
}

/**
 * Commit the worker's changes on the task branch with the user's own git identity and the
 * message `fry: <title>`. Resolves with the branch's head commit, or undefined when there was
 * nothing new to commit.
 */
export async function commitWorktree(wt: Worktree, title: string): Promise<string | undefined> {
  return serial(wt.repo, async () => {
    await stageAll(wt);
    const staged = await tryGit(wt.path, ["diff", "--cached", "--quiet"]);
    if (staged.ok) return undefined;
    const subject = `fry: ${title.replace(/\s+/g, " ").trim()}`.slice(0, 200);
    await git(wt.path, ["commit", "--no-verify", "-q", "-m", subject]);
    return (await git(wt.path, ["rev-parse", "HEAD"])).trim();
  });
}

export interface MergeResult {
  /** The merge commit on the current branch. */
  commit: string;
  /** HEAD before the merge, to undo it if checks fail afterwards. */
  before: string;
}

/**
 * Merge the task branch into the main checkout's current branch with `git merge --no-ff`.
 * Refuses when the main checkout has uncommitted changes to tracked files (it never stashes),
 * and aborts a conflicted merge so the checkout is left as it was.
 */
export async function mergeWorktree(wt: Worktree, opts: { message?: string } = {}): Promise<MergeResult> {
  return serial(wt.repo, async () => {
    const dirty = await dirtyFiles(wt.repo);
    if (dirty.length > 0) throw new GitError(`The main checkout has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}); commit or stash them, then merge ${wt.branch} yourself.`, "");
    const before = (await git(wt.repo, ["rev-parse", "HEAD"])).trim();
    const message = opts.message ?? `fry: merge ${wt.task}`;
    const merged = await tryGit(wt.repo, ["merge", "--no-ff", "--no-edit", "-m", message, wt.branch]);
    if (!merged.ok) {
      await tryGit(wt.repo, ["merge", "--abort"]);
      throw new GitError(`Merging ${wt.branch} failed${/conflict/i.test(merged.err) ? " with conflicts" : ""}; the branch is kept. ${merged.err.split("\n").slice(-2).join(" ")}`.trim(), merged.err);
    }
    return { commit: (await git(wt.repo, ["rev-parse", "HEAD"])).trim(), before };
  });
}

/**
 * Undo a merge made by mergeWorktree, when HEAD is still that merge commit. Uses
 * `reset --keep`, which refuses rather than discard local changes.
 */
export async function undoMerge(wt: Worktree, merge: MergeResult): Promise<boolean> {
  return serial(wt.repo, async () => {
    const head = (await git(wt.repo, ["rev-parse", "HEAD"])).trim();
    if (head !== merge.commit) return false;
    return (await tryGit(wt.repo, ["reset", "--keep", merge.before])).ok;
  });
}

/**
 * Remove the worktree's folder. The branch is deleted only when asked (after a merge);
 * a failed task's branch is kept for the user to look at.
 */
export async function removeWorktree(wt: Worktree, opts: { deleteBranch?: boolean } = {}, locked = false): Promise<void> {
  const remove = async () => {
    if (existsSync(wt.path)) {
      const r = await tryGit(wt.repo, ["worktree", "remove", "--force", wt.path]);
      // Windows keeps the folder of a program that was stopped for a moment longer.
      if (!r.ok) rmSync(wt.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
    await tryGit(wt.repo, ["worktree", "prune"]);
    if (opts.deleteBranch) await tryGit(wt.repo, ["branch", "-D", wt.branch]);
  };
  // Within `serial` already, waiting for it would never end.
  await (locked ? remove() : serial(wt.repo, remove));
}

/** Task branches Fry kept (`fry/*`), for `fry delegate --clean` and reports. */
export async function keptBranches(cwd: string): Promise<string[]> {
  const repo = await gitRoot(cwd);
  const out = await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/fry/"]);
  return out.split("\n").filter(Boolean);
}

/**
 * Remove every Fry worktree of this repository and delete the kept `fry/*` branches
 * (`fry delegate --clean`). The current branch is never deleted.
 */
export async function cleanWorktrees(cwd: string, dataDir: string): Promise<{ worktrees: string[]; branches: string[] }> {
  const repo = await gitRoot(cwd);
  return serial(repo, async () => {
    const dir = worktreesDir(dataDir, repo);
    const removed: string[] = [];
    const listed = await git(repo, ["worktree", "list", "--porcelain"]);
    for (const line of listed.split("\n")) {
      if (!line.startsWith("worktree ")) continue;
      // Git writes forward slashes on Windows too.
      const path = normalize(line.slice(9));
      if (!path.startsWith(dir + sep)) continue;
      const r = await tryGit(repo, ["worktree", "remove", "--force", path]);
      if (!r.ok) rmSync(path, { recursive: true, force: true });
      removed.push(path);
    }
    if (existsSync(dir)) {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (!removed.includes(path)) {
          rmSync(path, { recursive: true, force: true });
          removed.push(path);
        }
      }
    }
    await tryGit(repo, ["worktree", "prune"]);
    const current = await currentBranch(repo);
    const branches = (await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads/fry/"])).split("\n").filter((b) => b && b !== current);
    for (const b of branches) await tryGit(repo, ["branch", "-D", b]);
    return { worktrees: removed, branches };
  });
}
