import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Checkpoints, EventLog, Session, type SessionOptions, TasteStore } from "../src/index.js";
import { addRule, cleanRule, parseRule, refusedEdit, type TasteNote } from "../src/taste.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

// Taste (Phase 16 §2): notes of what the user corrects, one rule at a time, and only on their yes.

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fry-taste-"));
  cwd = join(dir, "work");
  execFileSync("git", ["init", "-q", cwd]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function open(over: Partial<SessionOptions> = {}) {
  const provider = new ScriptedProvider();
  const taste = new TasteStore(join(dir, "data"), cwd);
  const session = Session.create({
    log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "t", mode: "full", snapshot: () => ({ cwd }), spillRoot: join(dir, "spill"),
    checkpoints: new Checkpoints({ workspace: cwd, storeDir: join(dir, "cp") }), taste, ...over,
  });
  return { session, provider, taste };
}
const write = (path: string, content: string) => ({ calls: [{ name: "write", args: { path, content } }] });
const note = (n: Partial<TasteNote> = {}): TasteNote => ({ kind: "changed", path: "a.ts", what: "- a\n+ b", at: 1, ...n });

describe("taste", () => {
  it("notes what the user changes in Fry's files, also in the next session, and nothing else", async () => {
    const first = open();
    first.provider.queue(write("a.ts", 'const a = "x";\nconst b = 1;\n'), { text: "ok" });
    await first.session.prompt("make a");
    first.session.close();
    writeFileSync(join(cwd, "a.ts"), "const a = 'x';\nconst b = 1;\n");
    writeFileSync(join(cwd, "mine.ts"), "my own\n");
    const second = open();
    second.provider.queue({ text: "hello" }, { text: "again" });
    await second.session.prompt("hi");
    expect(second.taste.notes).toMatchObject([{ kind: "changed", path: "a.ts" }]);
    expect(second.taste.notes[0]!.what).toContain("- const a = \"x\";\n+ const a = 'x';");
    // Seen once.
    await second.session.prompt("hi again");
    expect(second.taste.notes).toHaveLength(1);
  });

  it("does not take its own undo, or another branch, for a correction", async () => {
    const { session, provider, taste } = open();
    writeFileSync(join(cwd, "a.ts"), "old\n");
    provider.queue({ calls: [{ name: "read", args: { path: "a.ts" } }] }, write("a.ts", "new\n"), { text: "ok" }, { text: "hm" });
    await session.prompt("change a");
    await session.undo();
    expect(readFileSync(join(cwd, "a.ts"), "utf8")).toBe("old\n");
    await session.prompt("next");
    expect(taste.notes).toEqual([]);
    provider.queue(write("b.ts", "b\n"), { text: "ok" }, { text: "hm" });
    await session.prompt("make b");
    for (const f of ["b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"]) writeFileSync(join(cwd, f), `${f} of another branch\n`);
    await session.prompt("next");
    expect(taste.notes).toEqual([]);
  });

  it("notes refused edits with the user's words, proposes a rule from them, and writes it on a yes", async () => {
    const { session, provider, taste } = open({ mode: "ask" });
    session.subscribe((e) => void (e.type === "permission.requested" && session.respond(e.request.callId, { decision: "deny", feedback: "no default exports, ever" })));
    provider.queue(write("a.ts", "export default 1;\n"), { text: "I see." });
    await session.prompt("make a");
    expect(taste.notes).toMatchObject([{ kind: "refused", path: "a.ts", words: "no default exports, ever", what: "export default 1;\n" }]);

    provider.queue({ text: '```json\n{"rule": "- Use named exports,\\u202e never default ones.", "from": [1, 7]}\n```' });
    const said = await session.tasteCommand("");
    expect(said).toContain("Use named exports, never default ones.");
    expect(provider.requests.at(-1)!.tools).toEqual([]);
    expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain("no default exports, ever");
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
    // Shown again without asking the model again.
    const asked = provider.requests.length;
    expect(await session.tasteCommand("")).toBe(said);
    expect(provider.requests).toHaveLength(asked);
    expect(await session.tasteCommand("yes")).toBe("Added to AGENTS.md: Use named exports, never default ones.");
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe("## Learned from your changes\n\n- Use named exports, never default ones.\n");
    expect(taste.notes).toEqual([]);
    expect(await session.tasteCommand("yes")).toContain("no rule to add");
  });

  it("does not propose what was refused, and says when there is no habit", async () => {
    const { session, provider, taste } = open();
    taste.add(note());
    taste.add(note({ at: 2, path: "b.ts" }));
    provider.queue({ text: '{"rule": "Use b.", "from": [1, 2]}' });
    await session.tasteCommand("");
    expect(await session.tasteCommand("no")).toContain("not be proposed again");
    taste.add(note({ at: 3 }));
    provider.queue({ text: '{"rule": null}' });
    expect(await session.tasteCommand("")).toContain("No habit shows yet in one correction");
    expect(JSON.stringify(provider.requests.at(-1)!.messages)).toContain("- Use b.");
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
  });

  it("tells once for every few corrections", async () => {
    const { session, provider, taste } = open();
    for (let i = 0; i < 3; i++) taste.add(note({ at: i }));
    provider.queue({ text: "a" }, { text: "b" });
    await session.prompt("one");
    await session.prompt("two");
    expect(session.events().filter((e) => e.type === "notice" && e.text.includes("/taste"))).toHaveLength(1);
  });

  it("holds the model's answer to what was asked", () => {
    const notes = [note(), note({ at: 2 }), note({ at: 3, words: "why" })];
    expect(parseRule('{"rule":"R","from":[1,2]}', notes)?.from).toHaveLength(2);
    // One correction is no habit, unless it was explained.
    expect(parseRule('{"rule":"R","from":[1,1]}', notes)).toBeUndefined();
    expect(parseRule('{"rule":"R","from":[3]}', notes)?.rule).toBe("R");
    for (const bad of ["no", '{"rule":"R"}', '{"rule":"R","from":[9,8]}', `{"rule":"${"x".repeat(400)}","from":[1,2]}`]) expect(parseRule(bad, notes), bad).toBeUndefined();
    expect(cleanRule("## Do\nthis")).toBe("Do this");
    expect(refusedEdit({ changes: [{ path: "a", old_string: "x", new_string: "y" }] })).toEqual({ path: "a", what: "- x\n+ y" });
  });

  it("adds rules to the list that is there, and to CLAUDE.md where that is what Fry reads", () => {
    writeFileSync(join(cwd, "CLAUDE.md"), "# Mine\n\nText.\n");
    addRule(cwd, "One.");
    addRule(cwd, "Two.");
    expect(existsSync(join(cwd, "AGENTS.md"))).toBe(false);
    writeFileSync(join(cwd, "CLAUDE.md"), `${readFileSync(join(cwd, "CLAUDE.md"), "utf8")}\n## After\n\nMore.\n`);
    addRule(cwd, "Three.");
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe("# Mine\n\nText.\n\n## Learned from your changes\n\n- One.\n- Two.\n- Three.\n\n## After\n\nMore.\n");
  });
});
