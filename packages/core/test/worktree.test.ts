import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  cleanWorktrees,
  commitWorktree,
  createWorktree,
  dirtyFiles,
  keptBranches,
  mergeWorktree,
  removeWorktree,
  undoMerge,
  worktreeDiff,
} from "../src/worktree.js";

const ID = { GIT_AUTHOR_NAME: "Test User", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test User", GIT_COMMITTER_EMAIL: "test@example.com" };

export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: { ...process.env, ...ID }, encoding: "utf8" });
}

/** A temp repository with one commit and a local identity, plus a data folder. */
export function tempRepo(): { repo: string; data: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fry-wt-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  sh(repo, "config", "user.name", "Test User");
  sh(repo, "config", "user.email", "test@example.com");
  sh(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "one\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "init");
  return { repo, data: join(root, "data") };
}

describe("worktrees", () => {
  it("creates a worktree on its own branch outside the repository", async () => {
    const { repo, data } = tempRepo();
    const wt = await createWorktree({ cwd: repo, dataDir: data, run: "run1", task: "Add Retry!" });
    expect(wt.branch).toBe("fry/run1/add-retry");
    expect(wt.path).toBe(join(data, "worktrees", "repo", "run1-add-retry"));
    expect(readFileSync(join(wt.path, "a.txt"), "utf8")).toBe("one\n");
    expect(sh(repo, "status", "--porcelain")).toBe("");
    expect(wt.base).toBe(sh(repo, "rev-parse", "HEAD").trim());
    // Creating it again (a resumed run) attaches to the same branch.
    const again = await createWorktree({ cwd: repo, dataDir: data, run: "run1", task: "Add Retry!" });
    expect(again.path).toBe(wt.path);
  });

  it("diffs new and changed files, commits as the user, and merges with --no-ff", async () => {
    const { repo, data } = tempRepo();
    const wt = await createWorktree({ cwd: repo, dataDir: data, run: "r", task: "t1" });
    expect((await worktreeDiff(wt)).stat).toBe("");
    writeFileSync(join(wt.path, "a.txt"), "one\ntwo\n");
    writeFileSync(join(wt.path, "b.txt"), "new\n");
    const diff = await worktreeDiff(wt, { patch: true });
    expect(diff.files.sort()).toEqual(["a.txt", "b.txt"]);
    expect(diff.stat).toMatch(/2 files changed/);
    expect(diff.patch).toContain("+two");
    const commit = await commitWorktree(wt, "add two");
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(sh(wt.path, "log", "-1", "--format=%an <%ae>|%s|%b")).toBe("Test User <test@example.com>|fry: add two|\n");
    expect(await commitWorktree(wt, "nothing")).toBeUndefined();
    // Still reported against the base after the commit.
    expect((await worktreeDiff(wt)).files.sort()).toEqual(["a.txt", "b.txt"]);

    const merge = await mergeWorktree(wt);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("new\n");
    expect(sh(repo, "rev-list", "--parents", "-n1", "HEAD").trim().split(" ")).toHaveLength(3);
    expect(merge.before).not.toBe(merge.commit);
    await removeWorktree(wt, { deleteBranch: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(await keptBranches(repo)).toEqual([]);
  });

  it("refuses to merge into a dirty checkout and aborts conflicts", async () => {
    const { repo, data } = tempRepo();
    const wt = await createWorktree({ cwd: repo, dataDir: data, run: "r", task: "t" });
    writeFileSync(join(wt.path, "a.txt"), "theirs\n");
    await commitWorktree(wt, "theirs");

    writeFileSync(join(repo, "a.txt"), "dirty\n");
    expect(await dirtyFiles(repo)).toEqual(["a.txt"]);
    await expect(mergeWorktree(wt)).rejects.toThrow(/uncommitted changes \(a\.txt\)/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("dirty\n");

    sh(repo, "commit", "-q", "-am", "ours");
    await expect(mergeWorktree(wt)).rejects.toThrow(/with conflicts/);
    expect(sh(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("dirty\n");
  });

  it("undoes a merge, keeps failed branches and cleans them", async () => {
    const { repo, data } = tempRepo();
    const wt = await createWorktree({ cwd: repo, dataDir: data, run: "r", task: "t" });
    writeFileSync(join(wt.path, "c.txt"), "c\n");
    await commitWorktree(wt, "c");
    const merge = await mergeWorktree(wt);
    expect(await undoMerge(wt, merge)).toBe(true);
    expect(existsSync(join(repo, "c.txt"))).toBe(false);

    await removeWorktree(wt);
    expect(existsSync(wt.path)).toBe(false);
    expect(await keptBranches(repo)).toEqual(["fry/r/t"]);

    const other = await createWorktree({ cwd: repo, dataDir: data, run: "r", task: "u" });
    const cleaned = await cleanWorktrees(repo, data);
    expect(cleaned.branches.sort()).toEqual(["fry/r/t", "fry/r/u"]);
    expect(cleaned.worktrees).toEqual([other.path]);
    expect(await keptBranches(repo)).toEqual([]);
  });
});
