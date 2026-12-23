import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { recentFiles } from "../src/context/compact.js";
import { createHookRunner, EventLog, Redactor, Session, type SessionEvent, type SessionOptions } from "../src/index.js";
import { checkPermission, type PermissionInput, suggestRule } from "../src/permissions.js";
import { changedPaths, editedPaths, editTool } from "../src/tools/edit.js";
import { createToolState } from "../src/tools/registry.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const temp = () => mkdtempSync(join(tmpdir(), "fry-edits-"));

function setup(files: Record<string, string>) {
  const root = temp();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const state = createToolState(root, join(temp(), "spill"));
  for (const path of Object.keys(files)) state.files.mark(join(state.root, path));
  let n = 0;
  const run = (args: Parameters<typeof editTool.execute>[0]) => editTool.execute(args, { state, callId: `c${++n}`, signal: new AbortController().signal, progress: () => {} });
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  return { root, state, run, read };
}

describe("several edits in one call", () => {
  it("changes many files, and says what it did in each", async () => {
    const names = Array.from({ length: 8 }, (_, i) => `src/f${i}.js`);
    const { run, read } = setup(Object.fromEntries(names.map((n) => [n, "const a = 1;\nconst b = 2;\n"])));
    const out = await run({ changes: names.map((path) => ({ path, old_string: "a = 1", new_string: "a = 10" })) });
    expect(out.content).toMatch(/^Made 8 edits in 8 files \(\+8 −8\)\./);
    for (const n of names) {
      expect(read(n)).toBe("const a = 10;\nconst b = 2;\n");
      expect(out.content).toContain(`${n} (+1 −1)\n1\tconst a = 10;`);
    }
    expect(changedPaths(out.details)).toEqual(names);
    expect(out.details?.diff).toMatchObject({ added: 8, removed: 8 });
  });

  it("changes nothing when one of them cannot be made, and names every miss", async () => {
    const files = { "a.js": "one\n", "b.js": "two\n", "c.js": "x\nx\n" };
    const { run, read } = setup(files);
    const error = await run({
      changes: [
        { path: "a.js", old_string: "one", new_string: "1" },
        { path: "b.js", old_string: "three", new_string: "3" },
        { path: "c.js", old_string: "x", new_string: "y" },
        { path: "gone.js", old_string: "x", new_string: "y" },
      ],
    }).catch((e: Error) => e.message);
    expect(error).toMatch(/^Nothing was changed: 3 of 4 edits cannot be made\./);
    expect(error).toContain("changes[1]: old_string was not found in b.js");
    expect(error).toContain("changes[2]: old_string matches 2 places in c.js");
    expect(error).toContain("changes[3]: gone.js does not exist");
    for (const [name, text] of Object.entries(files)) expect(read(name)).toBe(text);
  });

  it("makes edits to one file in order, each on what the one before left, and shows where they ended up", async () => {
    const { run, read } = setup({ "a.js": "top\nmid\nend\n" });
    const out = await run({ path: "a.js", changes: [{ old_string: "end", new_string: "END" }, { old_string: "top", new_string: "one\ntwo\nthree" }, { old_string: "three", new_string: "3" }] });
    expect(read("a.js")).toBe("one\ntwo\n3\nmid\nEND\n");
    expect(out.content).toContain("Made 3 edits in 1 file");
    expect(out.content).toContain("5\tEND");
    expect(changedPaths(out.details)).toEqual(["a.js"]);
  });

  it("keeps Windows line ends, and refuses a file that was not read or a call that is neither form", async () => {
    const { root, run, read } = setup({ "w.txt": "a\r\nb\r\n", "u.txt": "a\n" });
    await run({ changes: [{ path: "w.txt", old_string: "a\nb", new_string: "a\nB" }, { path: "u.txt", old_string: "a", new_string: "A" }] });
    expect(read("w.txt")).toBe("a\r\nB\r\n");
    writeFileSync(join(root, "new.txt"), "a\n");
    await expect(run({ changes: [{ path: "u.txt", old_string: "A", new_string: "a" }, { path: "new.txt", old_string: "a", new_string: "b" }] })).rejects.toThrow("changes[1]: Read new.txt before changing it.");
    expect(read("u.txt")).toBe("A\n");
    await expect(run({ path: "u.txt" })).rejects.toThrow('missing required field "old_string"');
    await expect(run({ changes: [{ old_string: "A", new_string: "b" }] })).rejects.toThrow("changes[0] has no path");
    await expect(run({ path: "u.txt", old_string: "A", new_string: "b", changes: [{ old_string: "A", new_string: "c" }] })).rejects.toThrow("changes[1]");
    expect(read("u.txt")).toBe("A\n");
    // Models also write the first edit beside the list, once or twice, or leave the fields empty.
    await run({ path: "u.txt", old_string: "A", new_string: "b", changes: [{ path: "w.txt", old_string: "a", new_string: "A" }] });
    expect([read("u.txt"), read("w.txt")]).toEqual(["b\n", "A\r\nB\r\n"]);
    await run({ path: "u.txt", old_string: "b", new_string: "c", changes: [{ path: "u.txt", old_string: "b", new_string: "c" }] });
    await run({ path: "", old_string: "", new_string: "", changes: [{ path: "u.txt", old_string: "c", new_string: "d" }] });
    expect(read("u.txt")).toBe("d\n");
    expect(editedPaths({ path: "a.txt", old_string: "x", new_string: "y", changes: [{ path: "b.txt", old_string: "x", new_string: "y" }] })).toEqual(["a.txt", "b.txt"]);
    await expect(run({ path: "u.txt", changes: Array.from({ length: 31 }, () => ({ old_string: "A", new_string: "b" })) })).rejects.toThrow("At most 30");
  });

  // Windows has no such permission, and root may write anything.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("puts back what it wrote when a later file cannot be written", async () => {
    const { root, run, read } = setup({ "a.js": "one\n", "locked.js": "one\n" });
    chmodSync(join(root, "locked.js"), 0o444);
    await expect(run({ changes: ["a.js", "locked.js"].map((path) => ({ path, old_string: "one", new_string: "two" })) })).rejects.toThrow(/Could not write locked\.js.*Nothing was changed/);
    expect(read("a.js")).toBe("one\n");
    // And the files still count as read.
    await run({ path: "a.js", old_string: "one", new_string: "1" });
  });
});

describe("permission for an edit of several files", () => {
  const root = "/work/repo";
  const many = (...rel: string[]): PermissionInput => ({ tool: "edit", kind: "write", subject: rel.join(", "), paths: rel.map((r) => (r.startsWith("/") ? r : `${root}/${r}`)), root });
  const decide = (input: PermissionInput, mode: Parameters<typeof checkPermission>[1], rules = {}) => checkPermission(input, mode, rules, "/home/me").decision;

  it("takes the strictest answer of all the files", () => {
    // The hole this must not have: a rule for one file letting the others through.
    expect(decide(many("src/a.js", "deploy.sh"), "ask", { allow: ["edit(src/**)"] })).toBe("ask");
    expect(decide(many("src/a.js", "/etc/hosts"), "auto-edit", { allow: ["edit(src/**)"] })).toBe("ask");
    expect(decide(many("src/a.js", "src/b.js"), "ask", { allow: ["edit(src/**)"] })).toBe("allow");
    expect(decide(many("src/a.js", ".env"), "full", { deny: ["edit(.env)"] })).toBe("deny");
    expect(decide(many("src/a.js", ".git/config"), "full")).toBe("deny");
    expect(decide(many("src/a.js", ".mcp.json"), "auto-edit")).toBe("ask");
    expect(decide(many("a.js", "b.js"), "auto-edit")).toBe("allow");
    expect(decide(many("a.js", "b.js"), "plan")).toBe("deny");
  });

  it("never leaves a file that starts programs to the guardian because another file may be", () => {
    expect(checkPermission(many("/tmp/x.js", ".mcp.json"), "auto", {}, "/home/me")).toMatchObject({ decision: "ask" });
    expect(checkPermission(many("/tmp/x.js", ".mcp.json"), "auto", {}, "/home/me").reviewable).toBeUndefined();
  });

  it("suggests a rule for their folder, or for one file when they share none", () => {
    expect(suggestRule("edit", "write", "", ["src/ui/a.js", "src/ui/deep/b.js"])).toBe("edit(src/ui/**)");
    expect(suggestRule("edit", "write", "", ["src/a/x.js", "lib/a/x.js"])).toBe("edit(src/a/x.js)");
    expect(suggestRule("edit", "write", "", ["/etc/hosts", "/srv/x"])).toBe("edit(/etc/hosts)");
    expect(suggestRule("edit", "write", "a.js", ["a.js"])).toBe("edit(a.js)");
  });
});

describe("an edit of several files in a session", () => {
  function open(over: Partial<SessionOptions> = {}) {
    const cwd = temp();
    for (const n of ["a.js", "b.js", "secret.js"]) writeFileSync(join(cwd, n), "one\n");
    const provider = new ScriptedProvider();
    const session = Session.create({ log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", mode: "auto-edit", instructions: false, snapshot: () => ({ cwd }), spillRoot: join(temp(), "spill"), redactor: new Redactor({}), ...over });
    session.markRead(["a.js", "b.js", "secret.js"].map((n) => join(cwd, n)));
    const seen: SessionEvent[] = [];
    session.subscribe((e) => seen.push(e));
    return { cwd, provider, session, seen };
  }
  const call = (...paths: string[]) => ({ calls: [{ name: "edit", args: { changes: paths.map((path) => ({ path, old_string: "one", new_string: "two" })) } }] });

  it("asks once, with one diff of all of them", async () => {
    const { cwd, provider, session, seen } = open({ mode: "ask" });
    session.subscribe((e) => {
      if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "allow-once" });
    });
    provider.queue(call("a.js", "b.js"), { text: "Done." });
    await session.prompt("go");
    const asked = seen.flatMap((e) => (e.type === "permission.requested" ? [e.request] : []));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.title).toBe("Edit 2 files: a.js, b.js");
    expect(asked[0]!.detail).toBe("--- a.js\n- one\n+ two\n--- b.js\n- one\n+ two");
    expect(readFileSync(join(cwd, "b.js"), "utf8")).toBe("two\n");
    expect(session.lastProof?.files.map((f) => f.path).sort()).toEqual(["a.js", "b.js"]);
    expect(recentFiles(session.events(), cwd).map((f) => f.changed)).toEqual([true, true]);
  });

  it("shows a hook each file, so one that guards a file still does", async () => {
    // As people write them for Claude Code: it looks at tool_input.file_path.
    const guard = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const p=JSON.parse(s).tool_input.file_path;if(p&&p.endsWith("secret.js")){console.error("hands off");process.exit(2)}})'`;
    const hooks = createHookRunner({ config: { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: guard }] }] }, projectDir: temp() });
    const { cwd, provider, session } = open({ hooks });
    provider.queue(call("a.js", "secret.js"), call("a.js", "b.js"), { text: "Done." });
    await session.prompt("go");
    const results = session.events().flatMap((e) => (e.type === "tool.result" ? [e] : []));
    expect(results[0]).toMatchObject({ isError: true, content: expect.stringContaining("hands off") });
    expect(results[1]).toMatchObject({ isError: false });
    expect(["a.js", "b.js", "secret.js"].map((n) => readFileSync(join(cwd, n), "utf8"))).toEqual(["two\n", "two\n", "one\n"]);
  }, 20_000);
});
