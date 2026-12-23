import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeCommand, EventLog, matchOption, workText, type Question, Session, type SessionEvent, type SessionOptions } from "../src/index.js";
import { formQuestions } from "../src/mcp/form.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

// Phase 11 §3–6: questions, assumptions, plans, and approvals that say more.
const open: Session[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

function setup(extra: Partial<SessionOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "fry-ask-"));
  const provider = new ScriptedProvider();
  const session = Session.create({ log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", snapshot: () => ({}), instructions: false, jobPollMs: 0, questions: "normal", ...extra });
  open.push(session);
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { cwd, provider, session, seen };
}
const DB = { question: "Which database?", why: "It decides the schema.", options: [{ label: "SQLite", detail: "one file" }, { label: "Postgres" }] };
const ask = (questions: unknown[], assume?: string) => ({ calls: [{ name: "ask_user", args: { questions, ...(assume ? { assume } : {}) } }] });
const results = (s: Session) => s.events().flatMap((e) => (e.type === "tool.result" ? [e.content] : []));

describe("ask_user", () => {
  it("waits for the user and gives the model the answers", async () => {
    const { session, provider } = setup();
    provider.queue(ask([DB, { question: "Which pages?", options: [{ label: "Home" }, { label: "About" }, { label: "Blog" }], multiple: true }]), { text: "ok" });
    session.subscribe((e) => {
      if (e.type === "question.asked") queueMicrotask(() => session.answer(e.request.id, [{ choices: [1] }, { choices: [0, 2], text: "no comments" }]));
    });
    await session.prompt("build a site");
    expect(results(session)[0]).toBe('1. Which database?\n→ Postgres\n\n2. Which pages?\n→ Home, Blog — "no comments"');
    expect(session.pendingQuestions).toEqual([]);
  });

  it("takes words sent while it waits as the answer, and an empty one as 'you decide'", async () => {
    const { session, provider } = setup();
    provider.queue(ask([DB]), ask([DB]), { text: "ok" });
    let n = 0;
    session.subscribe((e) => {
      if (e.type !== "question.asked") return;
      queueMicrotask(() => (n++ === 0 ? void session.prompt("MySQL please") : session.answer(e.request.id, [])));
    });
    await session.prompt("go");
    expect(results(session)[0]).toContain('→ "MySQL please"');
    expect(results(session)[1]).toContain("leaves this to you");
    // The second round in one turn comes with a reminder.
    expect(results(session)[0]).not.toContain("asked several times");
    expect(results(session)[1]).toContain("asked several times");
  });

  it("is not offered where nobody can answer, and ends with the work", async () => {
    expect(setup({ questions: undefined } as never).session.toolNames).not.toContain("ask_user");
    const { session, provider } = setup();
    provider.queue(ask([DB]), { text: "never" });
    session.subscribe((e) => {
      if (e.type === "question.asked") queueMicrotask(() => session.abort());
    });
    await session.prompt("go");
    expect(session.pendingQuestions).toEqual([]);
    expect(session.answer("gone", [])).toBe(false);
  });

  it("an answer never allows an action", async () => {
    const { session, provider, cwd } = setup();
    provider.queue(ask([{ question: "Shall I run it?", options: [{ label: "Yes" }, { label: "No" }] }]), { calls: [{ name: "bash", args: { command: "touch ran" } }] }, { text: "ok" });
    let asked = 0;
    session.subscribe((e) => {
      if (e.type === "question.asked") queueMicrotask(() => session.answer(e.request.id, [{ choices: [0] }]));
      if (e.type === "permission.requested") {
        asked++;
        queueMicrotask(() => session.respond(e.request.callId, { decision: "deny" }));
      }
    });
    await session.prompt("go");
    expect(asked).toBe(1);
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  });

  it("goes on with an assumption, which approves nothing, and hears an objection with what changed since", async () => {
    const { session, provider, seen } = setup({ mode: "auto-edit" });
    provider.queue(ask([DB], "I'll use SQLite"), { calls: [{ name: "write", args: { path: "db.ts", content: "sqlite" } }] }, { calls: [{ name: "bash", args: { command: "touch z" } }] }, { text: "switched" });
    let gates = 0;
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      gates++;
      expect(session.assumptions[0]).toMatchObject({ assumed: "I'll use SQLite", options: ["SQLite", "Postgres"] });
      queueMicrotask(() => {
        expect(session.object(session.assumptions[0]!.id, "Postgres")).toBe(true);
        session.respond(e.request.callId, { decision: "deny" });
      });
    });
    await session.prompt("go");
    expect(gates).toBe(1);
    expect(seen.some((e) => e.type === "question.asked")).toBe(false);
    const heard = session.events().find((e) => e.type === "user.message" && e.steer);
    expect(heard?.type === "user.message" && heard.text).toMatch(/^About your assumption "I'll use SQLite" \(Which database\?\): Postgres\n\n<assumption-rejected>Files changed since you assumed it: db\.ts\./);
    expect(session.assumptions).toEqual([]);
  });

  it("lists what was assumed in the whole session, and reworks what followed from one of them", async () => {
    const { session, provider } = setup({ mode: "full" });
    const TABS = { question: "Tabs?", options: [{ label: "Tabs" }, { label: "Spaces" }] };
    expect(changeCommand(session, "")).toContain("assumed nothing");
    provider.queue(ask([DB], "I'll use SQLite"), { calls: [{ name: "write", args: { path: "db.ts", content: "sqlite" } }] }, ask([TABS], "Tabs"), { calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "done" });
    await session.prompt("go");
    provider.queue({ text: "hello" });
    await session.prompt("an unrelated question");
    const list = changeCommand(session, "")!;
    expect(list).toContain("1. I'll use SQLite\n   Changed since: db.ts");
    expect(list).toContain("2. Tabs\n   No files changed since; 1 command run");
    expect(changeCommand(session, "1")).toContain("Which database? (SQLite, Postgres)");
    provider.queue({ text: "switched" });
    expect(changeCommand(session, "1 Postgres")).toBeUndefined();
    await vi.waitFor(() => expect(session.busy).toBe(false));
    const last = session.events().findLast((e) => e.type === "user.message");
    const text = last?.type === "user.message" ? last.text : "";
    expect(text).toContain('About your assumption "I\'ll use SQLite" (Which database?): Postgres');
    expect(text).toContain("db.ts");
    expect(text).toContain("`touch made`");
    expect(text).toContain('perhaps because of it: "Tabs"');
    // It no longer stands; the other one does.
    expect(session.standing.map((a) => a.assumed)).toEqual(["Tabs"]);
  });

  it("matches what is said to an option", () => {
    const q: Question = { question: "?", options: [{ label: "Use SQLite" }, { label: "Use Postgres" }, { label: "Keep both databases" }] };
    for (const [said, at] of [["two", 1], ["the first one", 0], ["Postgres.", 1], ["let's go with postgres please", 1], ["option 3", 2], ["keep both", 2], ["use sqlite", 0]] as const) expect(matchOption(q, said), said).toBe(at);
    for (const said of ["", "use", "mysql", "sqlite or postgres", "what do you mean"]) expect(matchOption(q, said), said).toBeUndefined();
  });
});

describe("propose_plan", () => {
  const plan = { calls: [{ name: "propose_plan", args: { goal: "Dark mode", steps: ["Add a theme", "Use it"], files: ["a.css"], check: "pnpm test" } }] };
  const run = async (answer: object, mode: SessionOptions["mode"]) => {
    const t = setup({ mode });
    t.provider.queue(plan, { text: "ok" });
    let shown = "";
    t.session.subscribe((e) => {
      if (e.type !== "question.asked") return;
      shown = e.request.plan ?? "";
      queueMicrotask(() => t.session.answer(e.request.id, [answer]));
    });
    await t.session.prompt("plan dark mode");
    return { ...t, shown, result: results(t.session)[0]! };
  };

  it("leaves plan mode on a yes, with its steps as the todo list, also after opening the session again", async () => {
    const { session, shown, result } = await run({ choices: [0] }, "plan");
    expect(shown).toBe("**Dark mode**\n\n1. Add a theme\n2. Use it\n\nFiles: `a.css`\n\nCheck: pnpm test");
    expect(result).toContain("approved the plan");
    expect(session.mode).toBe("auto-edit");
    expect(session.todos.map((t) => t.content)).toEqual(["Add a theme", "Use it"]);
  });

  it("never widens the mode the user set, and asks before edits when told to", async () => {
    expect((await run({ choices: [0] }, "ask")).session.mode).toBe("ask");
    expect((await run({ choices: [1] }, "auto-edit")).session.mode).toBe("ask");
  });

  it.each([[{}], [{ choices: [2] }], [{ text: "use a toggle" }]])("takes %j as not approved", async (answer) => {
    const { session, result } = await run(answer, "plan");
    expect(session.mode).toBe("plan");
    expect(session.todos).toEqual([]);
    expect(result).toContain("did not approve");
  });
});

describe("approvals", () => {
  const once = async (command: string, change?: string) => {
    const t = setup({ checkpoints: { snapshot: async () => undefined, restore: async () => ({ before: { id: "" }, changed: [] }) } });
    t.provider.queue({ calls: [{ name: "bash", args: { command } }] }, { text: "ok" });
    let undo: string | undefined;
    t.session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      undo = e.request.undo;
      queueMicrotask(() => t.session.respond(e.request.callId, { decision: "allow-once", ...(change ? { command: change } : {}) }));
    });
    await t.session.prompt("go");
    return { ...t, undo, result: results(t.session)[0]! };
  };

  it("runs the command as the user changed it, and tells the model", async () => {
    const { result, cwd, undo } = await once("touch a", "touch b");
    expect(result).toMatch(/^The user changed the command before allowing it\. What ran: touch b/);
    expect([existsSync(join(cwd, "a")), existsSync(join(cwd, "b"))]).toEqual([false, true]);
    expect(undo).toBe("/undo can bring back files in this folder; nothing else this does.");
  });
});

describe("on the side", () => {
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };

  it("answers /btw while a command runs, and keeps it out of the conversation", async () => {
    const { session, provider } = setup({ mode: "full" });
    provider.queue({ text: "On it.", calls: [{ name: "bash", args: { command: "sleep 0.4" } }] }, { text: "It is a to-do app." }, { text: "done" });
    const work = session.prompt("test it");
    await until(() => session.work.calls.length === 1);
    expect(workText(session)).toMatch(/^Working\. 0s so far, step 1\.\nNow: .*sleep 0\.4.* \(0s\)\nCost: \$0\.\d{4} this turn/);
    expect(await session.aside("what is this project?")).toBe("It is a to-do app.");
    const side = provider.requests[1]!.messages;
    // The call that still runs has a result, as providers require.
    expect(side.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(side[2]).toMatchObject({ content: "(still running)" });
    expect(session.busy).toBe(true);
    await work;
    expect(JSON.stringify(provider.requests[2]!.messages)).not.toContain("to-do app");
    expect(session.events().some((e) => e.type === "aside.answered")).toBe(true);
    expect(workText(session)).toMatch(/^Nothing is running\.\nCost: /);
  });

  it("pauses between steps, and goes on when told, on a message, or stops", async () => {
    const { session, provider } = setup({ mode: "full" });
    expect(session.pause()).toBe(false);
    const step = { calls: [{ name: "bash", args: { command: "sleep 0.05" } }] };
    provider.queue(step, step, step, { text: "never" });
    const work = session.prompt("go");
    const paused = async (requests: number) => {
      await until(() => session.work.calls.length === 1);
      expect(session.pause()).toBe(true);
      await until(() => session.work.calls.length === 0);
      await new Promise((r) => setTimeout(r, 60));
      expect(provider.requests).toHaveLength(requests);
      expect(workText(session)).toContain("Paused.");
    };
    await paused(1);
    expect(session.resume()).toBe(true);
    await paused(2);
    void session.prompt("use tabs");
    await paused(3);
    expect(JSON.stringify(provider.requests[2]!.messages.at(-1))).toContain("use tabs");
    session.abort();
    await work;
    expect(provider.requests).toHaveLength(3);
  });
});

describe("forms of MCP servers", () => {
  const form = (properties: object, required: string[] = []) => formQuestions("About you", { type: "object", properties, required });
  it("become questions, and answers the values the server asked for", () => {
    const f = form({ size: { type: "string", enum: ["s", "l"], enumNames: ["Small", "Large"] }, news: { type: "boolean" }, age: { type: "integer" }, name: { type: "string" } }, ["size"])!;
    expect(f.questions.map((q) => q.options.map((o) => o.label))).toEqual([["Small", "Large"], ["Yes", "No"], [], []]);
    expect(f.read([{ choices: [1] }, { text: "no" }, { text: "41" }, {}])).toEqual({ size: "l", news: false, age: 41 });
    expect(f.read([{}, {}, {}, {}])).toBeUndefined();
    expect(f.read([{ choices: [0] }, {}, { text: "old" }, {}])).toEqual({ size: "s" });
  });
  it("are refused when they want a secret, or something unknown", () => {
    expect(form({ password: { type: "string" } })).toBeUndefined();
    expect(form({ x: { type: "string", description: "Your API key" } })).toBeUndefined();
    expect(form({ x: { type: "object" } })).toBeUndefined();
    expect(formQuestions("Enter your access token", { properties: { v: { type: "string" } } })).toBeUndefined();
  });
});
