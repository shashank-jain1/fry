import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { CheckpointError, Checkpoints } from "../src/checkpoints.js";
import type { Checkpoint, CheckpointsOptions } from "../src/checkpoints.js";

// Git reads a personal ignore file from here even when told to skip the user's config.
// Point it at a folder of our own so the developer's ignore rules cannot change the results.
const configHome = realpathSync(mkdtempSync(join(tmpdir(), "fry-cp-config-")));
process.env.XDG_CONFIG_HOME = configHome;
afterAll(() => rmSync(configHome, { recursive: true, force: true }));

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(join(configHome, "git"), { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function read(root: string, path: string): string {
  return readFileSync(join(root, path), "utf8");
}

/** A temp workspace with the given files and a checkpoint store outside it. */
function setup(
  files: Record<string, string> = {},
  options: Partial<CheckpointsOptions> = {},
): { root: string; storeDir: string; cp: Checkpoints } {
  const root = tempDir("fry-cp-ws-");
  const storeDir = join(tempDir("fry-cp-store-"), "checkpoints");
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return { root, storeDir, cp: new Checkpoints({ workspace: root, storeDir, ...options }) };
}

async function snap(cp: Checkpoints, label: string): Promise<Checkpoint> {
  const checkpoint = await cp.snapshot(label);
  if (!checkpoint) throw new Error("checkpoints are not available");
  return checkpoint;
}

/** Run the user's git in a project repository, away from the developer's own git config. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=dev", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Every file under `dir` with a hash of its content. */
function fingerprint(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) fingerprint(path, base, out);
    else if (entry.isFile()) out[path.slice(base.length + 1)] = sha(path);
  }
  return out;
}

describe("Checkpoints: snapshot and restore", () => {
  it("brings back an edited file", async () => {
    const { root, cp } = setup({ "a.txt": "one\n", "b.txt": "keep\n" });
    const start = await snap(cp, "start");
    expect(start.id).toMatch(/^[0-9a-f]{40,64}$/);
    expect(start.label).toBe("start");
    expect(Math.abs(start.createdAt - Date.now())).toBeLessThan(60_000);

    write(root, "a.txt", "two\n");
    const result = await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    expect(read(root, "b.txt")).toBe("keep\n");
    expect(result.changed).toEqual([{ path: "a.txt", status: "modified" }]);
    expect(result.skipped).toEqual([]);
    expect(result.before.label).toBe("before restore");
    expect(result.before.id).not.toBe(start.id);
  });

  it("removes a file created since, and the folders it leaves empty", async () => {
    const { root, cp } = setup({ "a.txt": "one\n", "src/keep.ts": "x\n" });
    const start = await snap(cp, "start");
    write(root, "src/gen/deep/new.ts", "new\n");
    write(root, "top.txt", "new\n");

    const result = await cp.restore(start.id);
    expect(existsSync(join(root, "src/gen"))).toBe(false);
    expect(existsSync(join(root, "top.txt"))).toBe(false);
    expect(read(root, "src/keep.ts")).toBe("x\n");
    expect(result.changed).toEqual([
      { path: "src/gen/deep/new.ts", status: "deleted" },
      { path: "top.txt", status: "deleted" },
    ]);
  });

  it("brings back a deleted file", async () => {
    const { root, cp } = setup({ "docs/guide/a.md": "hello\n", "b.txt": "b\n" });
    const start = await snap(cp, "start");
    rmSync(join(root, "docs"), { recursive: true });

    const result = await cp.restore(start.id);
    expect(read(root, "docs/guide/a.md")).toBe("hello\n");
    expect(result.changed).toEqual([{ path: "docs/guide/a.md", status: "added" }]);
  });

  it("undoes what a shell command did", async () => {
    const { root, cp } = setup({ "a.txt": "one\n", "old/b.txt": "b\n", "c.txt": "c\n" });
    const start = await snap(cp, "start");
    execFileSync("sh", ["-c", "echo more >> a.txt && rm -r old && mkdir -p out && echo built > out/result.txt && mv c.txt d.txt"], {
      cwd: root,
    });

    const result = await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    expect(read(root, "old/b.txt")).toBe("b\n");
    expect(read(root, "c.txt")).toBe("c\n");
    expect(existsSync(join(root, "out"))).toBe(false);
    expect(existsSync(join(root, "d.txt"))).toBe(false);
    expect(result.changed).toEqual([
      { path: "a.txt", status: "modified" },
      { path: "c.txt", status: "added" },
      { path: "d.txt", status: "deleted" },
      { path: "old/b.txt", status: "added" },
      { path: "out/result.txt", status: "deleted" },
    ]);
  });

  it("handles folders and files with spaces and non-ASCII names", async () => {
    const names = ["my docs/читать меня.txt", "ünï cödé/日本語 ファイル.md", "a b/c d/e f.txt", "quote's \"q\".txt", "-dash.txt"];
    const { root, cp } = setup(Object.fromEntries(names.map((name) => [name, `original ${name}\n`])));
    const start = await snap(cp, "start");

    write(root, names[0]!, "changed\n");
    rmSync(join(root, names[1]!));
    write(root, names[2]!, "changed\n");
    rmSync(join(root, names[3]!));
    write(root, names[4]!, "changed\n");
    write(root, "new folder/новый файл.txt", "new\n");

    expect(await cp.diff(start.id)).toEqual([
      { path: "-dash.txt", status: "modified" },
      { path: "a b/c d/e f.txt", status: "modified" },
      { path: "my docs/читать меня.txt", status: "modified" },
      { path: "new folder/новый файл.txt", status: "added" },
      { path: "quote's \"q\".txt", status: "deleted" },
      { path: "ünï cödé/日本語 ファイル.md", status: "deleted" },
    ]);

    await cp.restore(start.id);
    for (const name of names) expect(read(root, name)).toBe(`original ${name}\n`);
    expect(existsSync(join(root, "new folder"))).toBe(false);
  });

  it("restores the executable bit", async () => {
    const { root, cp } = setup({ "run.sh": "#!/bin/sh\necho hi\n", "plain.txt": "x\n" });
    chmodSync(join(root, "run.sh"), 0o755);
    const start = await snap(cp, "start");

    chmodSync(join(root, "run.sh"), 0o644); // mode change only
    chmodSync(join(root, "plain.txt"), 0o755);
    const changed = await snap(cp, "modes changed");
    expect(changed.id).not.toBe(start.id);

    await cp.restore(start.id);
    expect(statSync(join(root, "run.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(root, "plain.txt")).mode & 0o111).toBe(0);

    rmSync(join(root, "run.sh")); // deleted: comes back executable
    await cp.restore(start.id);
    expect(statSync(join(root, "run.sh")).mode & 0o111).not.toBe(0);
    expect(read(root, "run.sh")).toBe("#!/bin/sh\necho hi\n");
  });

  it("stores symlinks as symlinks", async () => {
    const { root, cp } = setup({ "target.txt": "t\n", "other.txt": "o\n" });
    symlinkSync("target.txt", join(root, "link"));
    symlinkSync("/nonexistent/elsewhere", join(root, "dangling"));
    const start = await snap(cp, "start");

    rmSync(join(root, "link"));
    symlinkSync("other.txt", join(root, "link"));
    rmSync(join(root, "dangling"));
    await cp.restore(start.id);
    expect(lstatSync(join(root, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(root, "link"))).toBe("target.txt");
    expect(readlinkSync(join(root, "dangling"))).toBe("/nonexistent/elsewhere");
    expect(read(root, "target.txt")).toBe("t\n");
  });

  it("leaves ignored files alone", async () => {
    const { root, cp } = setup({
      ".gitignore": "node_modules/\n*.log\n",
      "sub/.gitignore": "build/\n",
      "a.txt": "one\n",
      "node_modules/pkg/index.js": "v1\n",
      "debug.log": "log v1\n",
      "sub/build/out.js": "out v1\n",
    });
    const start = await snap(cp, "start");

    write(root, "a.txt", "two\n");
    write(root, "node_modules/pkg/index.js", "v2\n");
    write(root, "node_modules/other/new.js", "new\n");
    write(root, "debug.log", "log v2\n");
    write(root, "sub/build/out.js", "out v2\n");
    write(root, "sub/src.ts", "created\n");
    expect(await cp.diff(start.id)).toEqual([
      { path: "a.txt", status: "modified" },
      { path: "sub/src.ts", status: "added" },
    ]);

    await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    expect(existsSync(join(root, "sub/src.ts"))).toBe(false);
    expect(read(root, "node_modules/pkg/index.js")).toBe("v2\n");
    expect(read(root, "node_modules/other/new.js")).toBe("new\n");
    expect(read(root, "debug.log")).toBe("log v2\n");
    expect(read(root, "sub/build/out.js")).toBe("out v2\n");
  });

  it("leaves files alone that the user's personal ignore file matches", async () => {
    write(configHome, "git/ignore", "*.swp\nnotes/\n");
    const { root, cp } = setup({ "a.txt": "one\n", ".a.txt.swp": "swap v1\n" });
    const start = await snap(cp, "start");
    write(root, "a.txt", "two\n");
    write(root, ".a.txt.swp", "swap v2\n");
    write(root, "notes/todo.md", "mine\n");
    expect(await cp.diff(start.id)).toEqual([{ path: "a.txt", status: "modified" }]);
    await cp.restore(start.id);
    expect(read(root, ".a.txt.swp")).toBe("swap v2\n");
    expect(read(root, "notes/todo.md")).toBe("mine\n");
  });

  it("does not delete ignored files that are in the way of a restored file", async () => {
    const { root, cp } = setup({ ".gitignore": "*.log\n", "thing": "a file\n", "pkg/mod.ts": "m\n" }, { maxFileBytes: 1000 });
    const start = await snap(cp, "start");

    // `thing` becomes a folder holding a recorded and an ignored file.
    rmSync(join(root, "thing"));
    write(root, "thing/tracked.txt", "t\n");
    write(root, "thing/run.log", "precious\n");
    // `pkg` becomes a file that is not recorded (too large), where the checkpoint has a folder.
    rmSync(join(root, "pkg"), { recursive: true });
    write(root, "pkg", Buffer.alloc(5000, "p"));

    const result = await cp.restore(start.id);
    expect(read(root, "thing/run.log")).toBe("precious\n");
    expect(existsSync(join(root, "thing/tracked.txt"))).toBe(false);
    expect(readFileSync(join(root, "pkg")).length).toBe(5000);
    expect(result.skipped).toEqual(["pkg/mod.ts", "thing"]);
    expect(result.changed).toEqual([{ path: "thing/tracked.txt", status: "deleted" }]);

    // With those out of the way, the same restore completes.
    rmSync(join(root, "thing"), { recursive: true });
    rmSync(join(root, "pkg"));
    const again = await cp.restore(start.id);
    expect(read(root, "thing")).toBe("a file\n");
    expect(read(root, "pkg/mod.ts")).toBe("m\n");
    expect(again.skipped).toEqual([]);
  });

  it("returns the same checkpoint when nothing changed", async () => {
    const { root, cp } = setup({ "a.txt": "one\n", "sub/b.txt": "b\n" });
    const first = await snap(cp, "first");
    const second = await snap(cp, "second");
    const third = await snap(cp, "third");
    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(await cp.list()).toEqual([first]);

    // Rewriting a file with the same content is not a change either.
    write(root, "a.txt", "one\n");
    expect((await snap(cp, "rewritten")).id).toBe(first.id);

    write(root, "a.txt", "two\n");
    const changed = await snap(cp, "changed");
    expect(changed.id).not.toBe(first.id);
    expect(changed.label).toBe("changed");
    expect((await snap(cp, "again")).id).toBe(changed.id);
  });

  it("can undo a restore", async () => {
    const { root, cp } = setup({ "a.txt": "A\n", "gone-later.txt": "x\n" });
    const a = await snap(cp, "A");
    write(root, "a.txt", "B\n");
    write(root, "new.txt", "made in B\n");
    rmSync(join(root, "gone-later.txt"));
    const b = await snap(cp, "B");
    write(root, "a.txt", "C, not yet recorded\n");

    const back = await cp.restore(a.id);
    expect(read(root, "a.txt")).toBe("A\n");
    expect(existsSync(join(root, "new.txt"))).toBe(false);
    expect(read(root, "gone-later.txt")).toBe("x\n");
    expect(back.before.id).not.toBe(b.id); // the unrecorded edit got its own checkpoint

    // Nothing changed since the restore: the state is checkpoint A again.
    expect((await snap(cp, "after undo")).id).toBe(a.id);

    const forward = await cp.restore(back.before.id);
    expect(read(root, "a.txt")).toBe("C, not yet recorded\n");
    expect(read(root, "new.txt")).toBe("made in B\n");
    expect(existsSync(join(root, "gone-later.txt"))).toBe(false);
    expect(forward.before.id).toBe(a.id);

    await cp.restore(b.id);
    expect(read(root, "a.txt")).toBe("B\n");
    expect((await cp.diff(b.id)).length).toBe(0);
  });

  it("records correctly after a restore", async () => {
    const { root, cp } = setup({ "a.txt": "A\n" });
    const a = await snap(cp, "A");
    write(root, "b.txt", "B\n");
    const b = await snap(cp, "B");
    await cp.restore(a.id);
    write(root, "c.txt", "C\n");
    const c = await snap(cp, "C");

    expect(await cp.diff(a.id, c.id)).toEqual([{ path: "c.txt", status: "added" }]);
    expect(await cp.diff(b.id, c.id)).toEqual([
      { path: "b.txt", status: "deleted" },
      { path: "c.txt", status: "added" },
    ]);
    expect((await cp.list()).map((x) => x.label)).toEqual(["C", "B", "A"]);
  });
});

describe("Checkpoints: diff, list, has", () => {
  it("reports added, modified and deleted files between checkpoints", async () => {
    const { root, cp } = setup({ "keep.txt": "k\n", "edit.txt": "1\n", "remove.txt": "r\n" });
    const a = await snap(cp, "a");
    write(root, "edit.txt", "2\n");
    rmSync(join(root, "remove.txt"));
    write(root, "dir/add.txt", "a\n");
    const b = await snap(cp, "b");

    expect(await cp.diff(a.id, b.id)).toEqual([
      { path: "dir/add.txt", status: "added" },
      { path: "edit.txt", status: "modified" },
      { path: "remove.txt", status: "deleted" },
    ]);
    expect(await cp.diff(b.id, a.id)).toEqual([
      { path: "dir/add.txt", status: "deleted" },
      { path: "edit.txt", status: "modified" },
      { path: "remove.txt", status: "added" },
    ]);
    expect(await cp.diff(a.id, a.id)).toEqual([]);

    // Without `to`: against the workspace as it is now.
    expect(await cp.diff(b.id)).toEqual([]);
    write(root, "keep.txt", "changed\n");
    expect(await cp.diff(b.id)).toEqual([{ path: "keep.txt", status: "modified" }]);
  });

  it("lists checkpoints newest first and survives a new instance", async () => {
    const { root, storeDir, cp } = setup({ "a.txt": "1\n" });
    const one = await snap(cp, "one");
    write(root, "a.txt", "2\n");
    const two = await snap(cp, "two\nwith a second line");
    write(root, "a.txt", "3\n");
    const three = await snap(cp, "");
    expect(two.label).toBe("two with a second line");
    expect(three.label).toBe("checkpoint");
    expect(await cp.list()).toEqual([three, two, one]);

    const reopened = new Checkpoints({ workspace: root, storeDir });
    expect(await reopened.list()).toEqual([three, two, one]);
    expect(await reopened.has(one.id)).toBe(true);
    expect((await snap(reopened, "unchanged")).id).toBe(three.id);
    await reopened.restore(one.id);
    expect(read(root, "a.txt")).toBe("1\n");
  });

  it("rejects unknown ids", async () => {
    const { cp } = setup({ "a.txt": "1\n" });
    const one = await snap(cp, "one");
    expect(await cp.has(one.id)).toBe(true);
    expect(await cp.has("0".repeat(40))).toBe(false);
    expect(await cp.has("--help")).toBe(false);
    expect(await cp.has("refs/fry/head")).toBe(false);
    await expect(cp.restore("0".repeat(40))).rejects.toBeInstanceOf(CheckpointError);
    await expect(cp.restore("HEAD")).rejects.toBeInstanceOf(CheckpointError);
    await expect(cp.diff("deadbeef")).rejects.toBeInstanceOf(CheckpointError);
    await expect(cp.diff(one.id, "nope")).rejects.toBeInstanceOf(CheckpointError);
    expect(await cp.list()).toEqual([one]); // a failed call records nothing
  });

  it("runs overlapping calls one after another", async () => {
    const { root, cp } = setup({ "a.txt": "1\n" });
    const first = snap(cp, "one");
    write(root, "a.txt", "2\n");
    const results = await Promise.all([first, snap(cp, "two"), snap(cp, "three"), cp.list()]);
    expect(results[1].id).toBe(results[2].id);
    expect(results[3].length).toBeGreaterThanOrEqual(1);
    const start = (await cp.list()).at(-1)!;
    const [restored, after] = await Promise.all([cp.restore(start.id), cp.snapshot("after")]);
    expect(restored.before.id).toBe(results[2].id);
    expect(after?.id).toBe(start.id);
  });
});

describe("Checkpoints: what is left out", () => {
  it("skips oversized files and never touches them", async () => {
    const big = Buffer.alloc(5000, "x");
    const { root, storeDir, cp } = setup({ "a.txt": "one\n" }, { maxFileBytes: 1000 });
    write(root, "data/big.bin", big);
    const start = await snap(cp, "start");
    expect((await snap(cp, "again")).id).toBe(start.id);

    // The big file's content is nowhere in the store.
    const stored = execFileSync("du", ["-sk", storeDir], { encoding: "utf8" });
    expect(Number(stored.split("\t")[0])).toBeLessThan(200);

    // A restore neither deletes it (although the checkpoint does not contain it) nor rewrites it.
    write(root, "a.txt", "two\n");
    write(root, "data/big.bin", Buffer.alloc(6000, "y"));
    write(root, "later-big.bin", big);
    expect(await cp.diff(start.id)).toEqual([{ path: "a.txt", status: "modified" }]);
    await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    expect(readFileSync(join(root, "data/big.bin")).length).toBe(6000);
    expect(readFileSync(join(root, "later-big.bin")).length).toBe(5000);
  });

  it("leaves a file alone that is oversized on one side of a restore", async () => {
    const { root, cp } = setup({ "grows.txt": "small\n", "a.txt": "one\n" }, { maxFileBytes: 1000 });
    write(root, "shrinks.txt", Buffer.alloc(5000, "x"));
    const start = await snap(cp, "start");

    write(root, "grows.txt", Buffer.alloc(5000, "g")); // recorded when small, too large now
    write(root, "shrinks.txt", "small now\n"); // too large then, recorded now
    write(root, "a.txt", "two\n");
    const later = await snap(cp, "later");
    expect(later.id).not.toBe(start.id);

    const result = await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    expect(readFileSync(join(root, "grows.txt")).length).toBe(5000);
    expect(read(root, "shrinks.txt")).toBe("small now\n");
    expect(result.skipped).toEqual(["grows.txt", "shrinks.txt"]);
    expect(result.changed).toEqual([{ path: "a.txt", status: "modified" }]);
  });

  it("does not break on nested git repositories", async () => {
    const { root, cp } = setup({ "a.txt": "one\n", "vendor/empty/file.txt": "e\n", "vendor/lib/lib.js": "v1\n" });
    git(join(root, "vendor/empty"), "init", "-q"); // no commit: plain `git add` fails on this
    git(join(root, "vendor/lib"), "init", "-q");
    git(join(root, "vendor/lib"), "add", "-A");
    git(join(root, "vendor/lib"), "commit", "-qm", "lib");
    const libHead = git(join(root, "vendor/lib"), "rev-parse", "HEAD");

    const start = await snap(cp, "start");
    expect((await snap(cp, "again")).id).toBe(start.id);

    write(root, "a.txt", "two\n");
    write(root, "vendor/lib/lib.js", "v2\n");
    write(root, "vendor/empty/more.txt", "m\n");
    git(join(root, "vendor/lib"), "commit", "-qam", "lib v2");
    // A repository created later, inside a folder that is already recorded.
    write(root, "tools/t.txt", "t\n");
    await snap(cp, "with tools");
    git(join(root, "tools"), "init", "-q");
    write(root, "tools/u.txt", "u\n");
    await snap(cp, "tools is a repo now");

    expect((await cp.diff(start.id)).filter((c) => c.path.startsWith("vendor"))).toEqual([]);
    await cp.restore(start.id);
    expect(read(root, "a.txt")).toBe("one\n");
    // Nested repositories are not covered: their files stay as they are.
    expect(read(root, "vendor/lib/lib.js")).toBe("v2\n");
    expect(read(root, "vendor/empty/more.txt")).toBe("m\n");
    expect(git(join(root, "vendor/lib"), "rev-parse", "HEAD")).not.toBe(libHead);
    expect(git(join(root, "vendor/lib"), "status", "--porcelain")).toBe("");
  });

  it("keeps file content byte for byte whatever .gitattributes says", async () => {
    const { root, cp } = setup({
      ".gitattributes": "* text eol=crlf\n*.bin filter=lfs diff=lfs merge=lfs -text\n",
      "unix.txt": "line 1\nline 2\n",
      "mixed.txt": "a\r\nb\nc\r\n",
      "blob.bin": "raw\n",
    });
    const start = await snap(cp, "start");
    for (const name of ["unix.txt", "mixed.txt", "blob.bin"]) rmSync(join(root, name));
    await cp.restore(start.id);
    expect(read(root, "unix.txt")).toBe("line 1\nline 2\n");
    expect(read(root, "mixed.txt")).toBe("a\r\nb\nc\r\n");
    expect(read(root, "blob.bin")).toBe("raw\n");
  });
});

describe("Checkpoints: the project's own repository", () => {
  /** Everything about the project's repository that must not change. */
  function projectState(root: string): Record<string, unknown> {
    return {
      head: git(root, "rev-parse", "HEAD"),
      branch: git(root, "symbolic-ref", "HEAD"),
      refs: git(root, "for-each-ref"),
      stash: git(root, "stash", "list"),
      staged: git(root, "diff", "--cached", "--name-status"),
      index: sha(join(root, ".git/index")),
      indexMtime: statSync(join(root, ".git/index")).mtimeMs,
    };
  }

  function project(): { root: string; storeDir: string; cp: Checkpoints } {
    const made = setup({ ".gitignore": "dist/\n", "src/a.ts": "a1\n", "src/b.ts": "b1\n", "README.md": "readme\n", "dist/out.js": "o\n" });
    const { root } = made;
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "first");
    write(root, "src/a.ts", "a2\n");
    git(root, "commit", "-qam", "second");
    // A hook that would leave a trace if anything ran it.
    write(root, ".git/hooks/post-checkout", "#!/bin/sh\ntouch \"$(git rev-parse --git-dir)/HOOK_RAN\"\n");
    write(root, ".git/hooks/post-index-change", "#!/bin/sh\ntouch \"$(git rev-parse --git-dir)/HOOK_RAN\"\n");
    chmodSync(join(root, ".git/hooks/post-checkout"), 0o755);
    chmodSync(join(root, ".git/hooks/post-index-change"), 0o755);
    // Some staged and some unstaged work in progress.
    write(root, "src/b.ts", "b2 staged\n");
    git(root, "add", "src/b.ts");
    write(root, "README.md", "readme, edited but not staged\n");
    write(root, "untracked.txt", "u\n");
    return made;
  }

  it("is left exactly as it was by snapshots and restores", async () => {
    const { root, storeDir, cp } = project();
    const statusBefore = git(root, "status", "--porcelain=v2", "--branch");
    const before = projectState(root);
    // The git commands above are the project's own and may have run its hooks. Start clean.
    rmSync(join(root, ".git/HOOK_RAN"), { force: true });
    const filesBefore = fingerprint(join(root, ".git"));

    const start = await snap(cp, "start");
    write(root, "src/a.ts", "a3 by the agent\n");
    write(root, "src/new.ts", "new\n");
    rmSync(join(root, "README.md"));
    const mid = await snap(cp, "mid");
    expect(mid.id).not.toBe(start.id);
    expect(await cp.diff(start.id, mid.id)).toEqual([
      { path: "README.md", status: "deleted" },
      { path: "src/a.ts", status: "modified" },
      { path: "src/new.ts", status: "added" },
    ]);
    await cp.restore(start.id);
    await cp.list();

    // Checked before running any git command in the project, which could itself refresh the index.
    expect(sha(join(root, ".git/index"))).toBe(before.index);
    expect(fingerprint(join(root, ".git"))).toEqual(filesBefore);
    expect(existsSync(join(root, ".git/HOOK_RAN"))).toBe(false);
    expect(existsSync(join(storeDir, "HOOK_RAN"))).toBe(false);
    expect(projectState(root)).toEqual(before);
    expect(git(root, "status", "--porcelain=v2", "--branch")).toBe(statusBefore);
    expect(read(root, "src/a.ts")).toBe("a2\n");
    expect(read(root, "README.md")).toBe("readme, edited but not staged\n");
    expect(read(root, "dist/out.js")).toBe("o\n");
    expect(existsSync(join(root, "src/new.ts"))).toBe(false);

    // The shadow repository is elsewhere and the workspace got no new files from it.
    expect(readdirSync(storeDir).length).toBe(1);
    expect(readdirSync(root).sort()).toEqual([".git", ".gitignore", "README.md", "dist", "src", "untracked.txt"]);
  });

  it("ignores git variables in the environment that point at the project", async () => {
    const { root } = project();
    const before = projectState(root);
    rmSync(join(root, ".git/HOOK_RAN"), { force: true });
    const filesBefore = fingerprint(join(root, ".git"));
    const saved = { ...process.env };
    // What a git hook or `git rebase --exec` would have set when starting Fry.
    process.env.GIT_DIR = join(root, ".git");
    process.env.GIT_INDEX_FILE = join(root, ".git/index");
    process.env.GIT_WORK_TREE = root;
    try {
      const guarded = new Checkpoints({ workspace: root, storeDir: join(tempDir("fry-cp-store-"), "cp") });
      const start = await snap(guarded, "start");
      write(root, "src/a.ts", "changed\n");
      await guarded.restore(start.id);
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    }
    expect(fingerprint(join(root, ".git"))).toEqual(filesBefore);
    expect(existsSync(join(root, ".git/HOOK_RAN"))).toBe(false);
    expect(read(root, "src/a.ts")).toBe("a2\n");
    expect(projectState(root)).toEqual(before);
  });
});

describe("Checkpoints: availability", () => {
  it("is off for the home folder, the root, and a missing folder", async () => {
    const storeDir = join(tempDir("fry-cp-store-"), "checkpoints");
    const home = new Checkpoints({ workspace: homedir(), storeDir });
    const availability = await home.available();
    expect(availability.ok).toBe(false);
    expect(availability.ok ? "" : availability.reason).toMatch(/home folder/);
    expect(await home.snapshot("x")).toBeUndefined();
    expect(await home.list()).toEqual([]);
    expect(await home.has("0".repeat(40))).toBe(false);
    await expect(home.restore("0".repeat(40))).rejects.toBeInstanceOf(CheckpointError);
    await expect(home.diff("0".repeat(40))).rejects.toBeInstanceOf(CheckpointError);
    expect(existsSync(storeDir)).toBe(false); // nothing was created for it

    expect((await new Checkpoints({ workspace: "/", storeDir }).available()).ok).toBe(false);
    expect((await new Checkpoints({ workspace: dirname(realpathSync(homedir())), storeDir }).available()).ok).toBe(false);
    expect((await new Checkpoints({ workspace: join(tmpdir(), "fry-does-not-exist"), storeDir }).available()).ok).toBe(false);
  });

  it("is off above the file limit, counting only files that are not ignored", async () => {
    const files: Record<string, string> = { ".gitignore": "ignored/\n" };
    for (let i = 0; i < 8; i++) files[`src/f${i}.txt`] = `${i}\n`;
    for (let i = 0; i < 40; i++) files[`ignored/g${i}.txt`] = `${i}\n`;

    const within = setup(files, { maxFiles: 9 }); // 8 files and .gitignore
    expect(await within.cp.available()).toEqual({ ok: true });
    expect(await within.cp.snapshot("fits")).toBeDefined();

    const over = setup(files, { maxFiles: 8 });
    const availability = await over.cp.available();
    expect(availability.ok).toBe(false);
    expect(availability.ok ? "" : availability.reason).toMatch(/more than 8 files/);
    expect(await over.cp.snapshot("too many")).toBeUndefined();
    expect(await over.cp.available()).toBe(availability); // cached
  });

  it("works in an empty workspace", async () => {
    const { root, cp } = setup();
    const empty = await snap(cp, "empty");
    expect((await snap(cp, "still empty")).id).toBe(empty.id);
    write(root, "first.txt", "1\n");
    expect(await cp.diff(empty.id)).toEqual([{ path: "first.txt", status: "added" }]);
    await cp.restore(empty.id);
    expect(readdirSync(root)).toEqual([]);
  });
});
