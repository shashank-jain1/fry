import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bashTool } from "../src/tools/bash.js";
import { editTool } from "../src/tools/edit.js";
import { globTool } from "../src/tools/glob.js";
import { grepTool, rgCommand } from "../src/tools/grep.js";
import { readTool } from "../src/tools/read.js";
import { builtinTools, createToolState, toolSchemas } from "../src/tools/registry.js";
import { todoTool } from "../src/tools/todo.js";
import type { ToolContext, ToolSessionState } from "../src/tools/types.js";
import { ToolError } from "../src/tools/types.js";
import { writeTool } from "../src/tools/write.js";
import { bashPath } from "../src/windows.js";

const dirs: string[] = [];
const states: ToolSessionState[] = [];
afterEach(() => {
  for (const state of states.splice(0)) for (const job of state.jobs.values()) job.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A temp workspace with the given files, plus tool state whose spill folder is outside it. */
function setup(files: Record<string, string | Buffer> = {}): { root: string; state: ToolSessionState } {
  const root = tempDir("fry-tools-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const state = createToolState(root, join(tempDir("fry-spill-"), "spill"));
  states.push(state);
  return { root, state };
}

/** grep and glob need ripgrep; FRY_RG can point at a binary that is not on the PATH. */
const hasRipgrep = spawnSync(rgCommand(), ["--version"]).status === 0;

let calls = 0;
function context(state: ToolSessionState, signal = new AbortController().signal, progress: string[] = []): ToolContext {
  return { state, callId: `call-${++calls}`, signal, progress: (text) => progress.push(text) };
}

/** Set a file's mtime to a fixed number of seconds since the epoch. */
function touch(path: string, seconds: number): void {
  utimesSync(path, seconds, seconds);
}

describe("read", () => {
  it("numbers lines and honours offset and limit", async () => {
    const { state } = setup({ "a.txt": "one\ntwo\nthree\n", "long.txt": Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n") });
    const all = await readTool.execute({ path: "a.txt" }, context(state));
    expect(all.content).toBe("1\tone\n2\ttwo\n3\tthree");
    const part = await readTool.execute({ path: "long.txt", offset: 3, limit: 2 }, context(state));
    expect(part.content).toBe("3\tl3\n4\tl4\n\n[Lines 3–4 of 10. Use offset=5 to read on.]");
    expect(part.details).toMatchObject({ lines: 2, total: 10, offset: 3 });
  });

  it("refuses binary files", async () => {
    const { state } = setup({ "img.bin": Buffer.from([0x89, 0x50, 0x00, 0x01]) });
    await expect(readTool.execute({ path: "img.bin" }, context(state))).rejects.toThrow(/binary file/);
  });
});

describe("write", () => {
  it("requires reading an existing file first", async () => {
    const { root, state } = setup({ "a.txt": "old\n" });
    await expect(writeTool.execute({ path: "a.txt", content: "new\n" }, context(state))).rejects.toThrow("Read a.txt before changing it.");
    await readTool.execute({ path: "a.txt" }, context(state));
    const out = await writeTool.execute({ path: "a.txt", content: "new\n" }, context(state));
    expect(out.content).toBe("Replaced a.txt (1 lines).");
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new\n");
  });

  it("creates new files and folders without a read", async () => {
    const { root, state } = setup();
    const out = await writeTool.execute({ path: "deep/er/b.txt", content: "x\ny\n" }, context(state));
    expect(out.content).toBe("Created deep/er/b.txt (2 lines).");
    expect(readFileSync(join(root, "deep/er/b.txt"), "utf8")).toBe("x\ny\n");
  });

  it("refuses a file changed on disk since it was read", async () => {
    const { root, state } = setup({ "a.txt": "old\n" });
    touch(join(root, "a.txt"), 1_000_000);
    await readTool.execute({ path: "a.txt" }, context(state));
    writeFileSync(join(root, "a.txt"), "someone else\n");
    touch(join(root, "a.txt"), 2_000_000);
    await expect(writeTool.execute({ path: "a.txt", content: "mine\n" }, context(state))).rejects.toThrow(/has changed since you read it/);
  });
});

describe("edit", () => {
  async function prepared(files: Record<string, string>, path: string) {
    const env = setup(files);
    await readTool.execute({ path }, context(env.state));
    return env;
  }

  it("replaces an exact match and shows the edited region", async () => {
    const { root, state } = await prepared({ "a.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n" }, "a.ts");
    const out = await editTool.execute({ path: "a.ts", old_string: "const b = 2;", new_string: "const b = 20;\nconst bb = 21;" }, context(state));
    expect(readFileSync(join(root, "a.ts"), "utf8")).toBe("const a = 1;\nconst b = 20;\nconst bb = 21;\nconst c = 3;\n");
    expect(out.content).toBe("Edited a.ts: 1 replacement (+2 −1).\n\n1\tconst a = 1;\n2\tconst b = 20;\n3\tconst bb = 21;\n4\tconst c = 3;");
    expect(out.details).toMatchObject({ path: "a.ts", replacements: 1, diff: { added: 2, removed: 1, truncated: false } });
    // The edit counts as seen, so a second edit needs no re-read.
    await editTool.execute({ path: "a.ts", old_string: "const c = 3;", new_string: "const c = 30;" }, context(state));
    expect(readFileSync(join(root, "a.ts"), "utf8")).toContain("const c = 30;");
  });

  it("falls back to a whitespace- and quote-insensitive match and re-indents", async () => {
    const file = "function f() {\n    if (x) {\n        return “hi”;   \n    }\n}\n";
    const { root, state } = await prepared({ "f.js": file }, "f.js");
    const out = await editTool.execute(
      { path: "f.js", old_string: 'if (x) {\n    return "hi";\n}', new_string: 'if (x) {\n    log();\n    return "hello";\n}' },
      context(state),
    );
    expect(readFileSync(join(root, "f.js"), "utf8")).toBe('function f() {\n    if (x) {\n        log();\n        return "hello";\n    }\n}\n');
    expect(out.content).toContain("Matched after ignoring whitespace and quote differences.");
  });

  it("matches a fragment that differs only in quote style", async () => {
    const { root, state } = await prepared({ "doc.md": "He said “hi” and left.\n" }, "doc.md");
    await editTool.execute({ path: "doc.md", old_string: 'said "hi"', new_string: 'said "bye"' }, context(state));
    expect(readFileSync(join(root, "doc.md"), "utf8")).toBe('He said "bye" and left.\n');
  });

  it("lists line numbers when the match is not unique, and replace_all replaces every one", async () => {
    const { root, state } = await prepared({ "x.py": "x = 1\ny = 2\nx = 1\n" }, "x.py");
    await expect(editTool.execute({ path: "x.py", old_string: "x = 1", new_string: "x = 9" }, context(state))).rejects.toThrow(
      "old_string matches 2 places in x.py (lines 1, 3). Include more surrounding lines to make it unique, or set replace_all.",
    );
    const out = await editTool.execute({ path: "x.py", old_string: "x = 1", new_string: "x = 9", replace_all: true }, context(state));
    expect(readFileSync(join(root, "x.py"), "utf8")).toBe("x = 9\ny = 2\nx = 9\n");
    expect(out.details).toMatchObject({ replacements: 2 });
    expect(out.content).toMatch(/^Edited x\.py: 2 replacements \(\+2 −2\)\./);
  });

  it("shows the closest lines on a miss", async () => {
    const file = "function sum(xs) {\n  let total = 0;\n  for (const x of xs) total += x;\n  return total;\n}\n\nexport { sum };\n";
    const { state } = await prepared({ "sum.js": file }, "sum.js");
    const error = await editTool
      .execute({ path: "sum.js", old_string: "  retrun totl;\n}", new_string: "  return total * 2;\n}" }, context(state))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as Error).message).toBe(
      "old_string was not found in sum.js. The closest line is 4:\n" +
        "2\t  let total = 0;\n3\t  for (const x of xs) total += x;\n4\t  return total;\n5\t}\n6\t\n" +
        "Copy the exact text from the file, or read it again.",
    );
  });

  it("refuses missing files, unread files, and empty or no-op edits", async () => {
    const { state } = setup({ "a.txt": "hello\n" });
    await expect(editTool.execute({ path: "nope.txt", old_string: "a", new_string: "b" }, context(state))).rejects.toThrow(/does not exist\. Use write/);
    await expect(editTool.execute({ path: "a.txt", old_string: "hello", new_string: "bye" }, context(state))).rejects.toThrow("Read a.txt before changing it.");
    await readTool.execute({ path: "a.txt" }, context(state));
    await expect(editTool.execute({ path: "a.txt", old_string: "", new_string: "x" }, context(state))).rejects.toThrow(/old_string is empty/);
    await expect(editTool.execute({ path: "a.txt", old_string: "hello", new_string: "hello" }, context(state))).rejects.toThrow(/nothing to change/);
  });

  it("keeps CRLF line endings", async () => {
    const { root, state } = await prepared({ "w.txt": "one\r\ntwo\r\nthree\r\n" }, "w.txt");
    await editTool.execute({ path: "w.txt", old_string: "one\ntwo", new_string: "one\n2" }, context(state));
    expect(readFileSync(join(root, "w.txt"), "utf8")).toBe("one\r\n2\r\nthree\r\n");
  });

  it("previews the diff, or nothing when the edit would fail", async () => {
    const { state } = setup({ "a.txt": "keep\nold\n" });
    expect(await editTool.preview!({ path: "a.txt", old_string: "old", new_string: "new" }, state)).toBe("  keep\n- old\n+ new");
    expect(await editTool.preview!({ path: "a.txt", old_string: "missing", new_string: "x" }, state)).toBeUndefined();
  });
});

describe.skipIf(!hasRipgrep)("grep (needs ripgrep)", () => {
  const files = {
    "src/a.ts": "export const foo = 1;\nconst bar = foo + 1;\n",
    "src/b.ts": "import { foo } from './a';\n",
    "README.md": "nothing here\n",
    ".hidden/c.ts": "foo\n",
    ".gitignore": "dist/\nignored.ts\n",
    "dist/out.ts": "foo\n",
    "ignored.ts": "foo\n",
  };

  it("lists matching files, respecting .gitignore without a git repo", async () => {
    const { state } = setup(files);
    const out = await grepTool.execute({ pattern: "foo" }, context(state));
    expect(out.content).toBe(".hidden/c.ts\nsrc/a.ts\nsrc/b.ts");
    expect(out.details).toEqual({ matches: 3, files: 3, mode: "files", truncated: false });
  });

  it("shows matching lines grouped by file, relative to the working directory", async () => {
    const { state } = setup(files);
    const out = await grepTool.execute({ pattern: "foo", path: "src", mode: "content" }, context(state));
    expect(out.content).toBe("src/a.ts\n1:export const foo = 1;\n2:const bar = foo + 1;\n\nsrc/b.ts\n1:import { foo } from './a';");
    expect(out.details).toEqual({ matches: 3, files: 2, mode: "content", truncated: false });
  });

  it("shows context lines and cuts at the limit", async () => {
    const { state } = setup({ "n.txt": "a\nhit 1\nb\nc\nd\nhit 2\ne\nhit 3\n" });
    const out = await grepTool.execute({ pattern: "hit", mode: "content", context: 1, limit: 2 }, context(state));
    expect(out.content).toBe("n.txt\n1-a\n2:hit 1\n3-b\n--\n5-d\n6:hit 2\n7-e\n\n[Showing 2 of 3 matching lines. Narrow the search or raise limit.]");
    expect(out.details).toMatchObject({ matches: 3, truncated: true });
  });

  it("counts matching lines per file", async () => {
    const { state } = setup(files);
    const out = await grepTool.execute({ pattern: "FOO", case_insensitive: true, mode: "count", glob: "*.ts" }, context(state));
    expect(out.content).toBe(".hidden/c.ts:1\nsrc/a.ts:2\nsrc/b.ts:1\n\n4 matching lines in 3 files.");
    expect(out.details).toEqual({ matches: 4, files: 3, mode: "count", truncated: false });
  });

  it("keeps .gitignore in force when a glob is given", async () => {
    const { state } = setup(files);
    const out = await grepTool.execute({ pattern: "foo", glob: "*.ts" }, context(state));
    expect(out.content.split("\n")).not.toContain("ignored.ts");
  });

  it("reports no matches as a plain result and a bad pattern as an error", async () => {
    const { state } = setup(files);
    const none = await grepTool.execute({ pattern: "zzz" }, context(state));
    expect(none).toEqual({ content: "No matches.", details: { matches: 0, files: 0, mode: "files", truncated: false } });
    const bad = await grepTool.execute({ pattern: "(" }, context(state));
    expect(bad.isError).toBe(true);
    expect(bad.content).toMatch(/regex parse error/);
  });

  it("describes the search", () => {
    const { state } = setup();
    expect(grepTool.describe({ pattern: "foo", path: "src" }, state)).toEqual({
      subject: "src",
      paths: [join(state.root, "src")],
      title: 'Search "foo" in src',
    });
  });
});

describe.skipIf(!hasRipgrep)("glob (needs ripgrep)", () => {
  it("lists files newest first and respects .gitignore", async () => {
    const { root, state } = setup({
      "old.ts": "",
      "src/mid.ts": "",
      "src/deep/new.ts": "",
      "notes.md": "",
      ".gitignore": "ignored.ts\nbuild/\n",
      "ignored.ts": "",
      "build/gen.ts": "",
    });
    touch(join(root, "old.ts"), 1000);
    touch(join(root, "src/mid.ts"), 2000);
    touch(join(root, "src/deep/new.ts"), 3000);
    const out = await globTool.execute({ pattern: "*.ts" }, context(state));
    expect(out.content).toBe("src/deep/new.ts\nsrc/mid.ts\nold.ts");
    expect(out.details).toEqual({ count: 3, truncated: false });

    const scoped = await globTool.execute({ pattern: "deep/**/*.ts", path: "src" }, context(state));
    expect(scoped.content).toBe("src/deep/new.ts");
  });

  it("says when nothing matches", async () => {
    const { state } = setup({ "a.ts": "" });
    expect((await globTool.execute({ pattern: "*.rs" }, context(state))).content).toBe("No files match.");
  });
});

describe("bash", () => {
  it("keeps the working directory across calls", async () => {
    const { root, state } = setup({ "sub/file.txt": "x" });
    const sub = realpathSync.native(join(root, "sub"));
    const moved = await bashTool.execute({ command: "cd sub" }, context(state));
    expect(moved.content).toBe(`(no output)\n\nWorking directory is now ${sub}.`);
    expect(state.shellCwd).toBe(sub);
    const here = await bashTool.execute({ command: "pwd && ls" }, context(state));
    expect(here.content).toBe(`${bashPath(sub)}\nfile.txt`);
    expect(here.isError).toBe(false);
    // The folder as bash prints it is one the other tools take.
    const file = await readTool.execute({ path: `${here.content.split("\n")[0]}/file.txt` }, context(state));
    expect(file.content).toContain("x");
    expect(file.isError ?? false).toBe(false);
  });

  it("treats a non-zero exit as an error and merges stderr in order", async () => {
    const { state } = setup();
    const out = await bashTool.execute({ command: "echo a; echo b >&2; echo c; exit 3" }, context(state));
    expect(out.content).toBe("a\nb\nc\n\n[exit code 3]");
    expect(out.isError).toBe(true);
    expect(out.details).toMatchObject({ exitCode: 3, timedOut: false, interrupted: false });
  });

  it("strips terminal escapes and streams progress", async () => {
    const { state } = setup();
    const progress: string[] = [];
    const out = await bashTool.execute(
      { command: "printf '\\033[31mred\\033[0m\\n'; printf 'step 1\\rstep 2\\n'" },
      context(state, undefined, progress),
    );
    expect(out.content).toBe("red\nstep 2");
    expect(progress.join("")).toContain("red");
  });

  it("stops a command at its timeout", async () => {
    const { state } = setup();
    const started = Date.now();
    const out = await bashTool.execute({ command: "echo begun; sleep 5", timeout: 1 }, context(state));
    expect(Date.now() - started).toBeLessThan(4000);
    expect(out.content).toBe("begun\n\n[timed out after 1s]");
    expect(out.isError).toBe(true);
    expect(out.details).toMatchObject({ timedOut: true, ...(process.platform === "win32" ? {} : { exitCode: null }) });
  });

  it("stops a command when the signal aborts", async () => {
    const { state } = setup();
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const started = Date.now();
    const out = await bashTool.execute({ command: "sleep 5" }, context(state, controller.signal));
    expect(Date.now() - started).toBeLessThan(4000);
    expect(out.content).toBe("(no output)\n\n[interrupted]");
    expect(out.details).toMatchObject({ interrupted: true });
  });

  it("saves oversized output to a spill file", async () => {
    const { state } = setup();
    const out = await bashTool.execute({ command: "seq 1 20000" }, context(state));
    const spilled = (out.details as { spilledPath?: string }).spilledPath;
    expect(spilled).toBeDefined();
    expect(readFileSync(spilled!, "utf8").split("\n")).toHaveLength(20000);
    expect(out.content.length).toBeLessThan(30_000);
    expect(out.content).toMatch(/^1\n2\n3\n/);
    expect(out.content).toMatch(/19999\n20000$/);
    expect(out.content).toContain(`Full output: ${spilled}`);
  });

  it("runs a background job whose log fills", async () => {
    const { state } = setup();
    const out = await bashTool.execute({ command: "echo started; sleep 0.3; echo finished", background: true }, context(state));
    const details = out.details as { jobId: string; logPath: string };
    expect(out.content).toMatch(/^Started background job job1 \(pid \d+\)\. Output goes to .+\. Read it with read or tail/);
    expect(state.jobs.get("job1")?.logPath).toBe(details.logPath);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !readFileSync(details.logPath, "utf8").includes("finished")) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(readFileSync(details.logPath, "utf8")).toBe("started\nfinished\n");
    while (Date.now() < deadline && state.jobs.get("job1")?.exitCode === undefined) await new Promise((r) => setTimeout(r, 20));
    expect(state.jobs.get("job1")?.exitCode).toBe(0);
  });

  it("falls back to the root when the shell's folder was deleted", async () => {
    const { root, state } = setup({ "gone/x": "" });
    state.shellCwd = join(root, "gone");
    rmSync(join(root, "gone"), { recursive: true });
    const out = await bashTool.execute({ command: "true" }, context(state));
    expect(out.content).toContain(`no longer exists; ran in ${root}.`);
    expect(state.shellCwd).toBe(root);
    expect(existsSync(root)).toBe(true);
  });
});

describe("todo", () => {
  it("replaces the list each call", async () => {
    const { state } = setup();
    const first = await todoTool.execute(
      {
        todos: [
          { content: "Find the bug", status: "completed" },
          { content: "Fix it", status: "in_progress" },
          { content: "Run the tests", status: "pending" },
        ],
      },
      context(state),
    );
    expect(first.content).toBe("Todos updated: 1 done, 1 in progress, 1 pending.");
    expect(state.todos).toHaveLength(3);
    const second = await todoTool.execute({ todos: [{ content: "Only this", status: "pending" }] }, context(state));
    expect(state.todos).toEqual([{ content: "Only this", status: "pending" }]);
    expect(second.details).toEqual({ todos: [{ content: "Only this", status: "pending" }] });
  });
});

describe("registry", () => {
  it("lists the nine tools sorted by name, with compact schemas", () => {
    const tools = builtinTools();
    expect(tools.map((t) => t.name)).toEqual(["bash", "edit", "glob", "grep", "read", "session_search", "task", "todo", "web_fetch", "write"]);
    const schemas = toolSchemas(tools);
    expect(Object.keys(schemas[0]!)).toEqual(["name", "description", "parameters"]);
    // About four characters per token: keep all nine well under 2,500 tokens.
    const size = JSON.stringify(schemas).length;
    expect(size).toBeLessThan(10_000);
  });
});
