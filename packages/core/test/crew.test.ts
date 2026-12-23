import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  Checkpoints,
  EventLog,
  helperEndLine,
  helpersCommand,
  isNewsLine,
  mergeWork,
  openCopy,
  overlap,
  Redactor,
  Session,
  type SessionEvent,
  type SessionOptions,
  type StreamRequest,
  within,
  writeWork,
} from "../src/index.js";
import { SIM_MODEL, SimProvider, type SimReply } from "./sim-provider.js";

const onWindows = process.platform === "win32";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A git project with one commit. */
function project(files: Record<string, string>): string {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-")));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "core.autocrlf", "false");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "first");
  return cwd;
}

type Reply = SimReply | ((req: StreamRequest) => SimReply);

/** Replies by who asks: the main model, or a helper by a word in its task. Each gives its replies in order. */
function crew(cwd: string, main: Reply[], helpers: Record<string, Reply[]>, over: Partial<SessionOptions> = {}) {
  const asked: Record<string, StreamRequest[]> = { main: [] };
  const provider = new SimProvider((req) => {
    // A helper's conversation begins with its task.
    const [first] = req.messages;
    const who = Object.keys(helpers).find((name) => first?.role === "user" && first.text.includes(`TASK-${name}:`));
    const list = who ? helpers[who]! : main;
    (asked[who ?? "main"] ??= []).push(req);
    const reply = list.shift() ?? { text: who ? `${who} is done.` : "Nothing more." };
    return typeof reply === "function" ? reply(req) : reply;
  });
  const log = new EventLog(":memory:");
  const data = realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-data-")));
  const opts: SessionOptions = {
    log,
    provider,
    model: SIM_MODEL,
    cwd,
    version: "test",
    snapshot: () => ({}),
    instructions: false,
    spillRoot: join(data, "spill"),
    redactor: new Redactor({}),
    jobPollMs: 0,
    mode: "full",
    helpers: { background: true, dataDir: data, checks: [] },
    ...over,
  };
  const session = Session.create(opts);
  const events: SessionEvent[] = [];
  session.subscribe((e) => events.push(e));
  return { session, provider, log, opts, data, asked, events };
}

const task = (name: string, args: Record<string, unknown> = {}) => ({
  name: "task",
  args: { agent: "general", description: `do ${name}`, prompt: `TASK-${name}: change what this name stands for, and say in one sentence what you did about it.`, owns: [`${name}.txt`], done: "the file says so", ...args },
});
/** Read, then write: a file that was not read is not replaced. */
const write = (path: string, content: string) => [{ name: "read", args: { path } }, { name: "write", args: { path, content } }];
const bash = (command: string) => ({ name: "bash", args: { command } });
const ended = (session: Session, id: string) => {
  const e = session.events().findLast((x) => x.type === "helper.ended" && x.id === id);
  return e?.type === "helper.ended" ? e.end : undefined;
};
const until = async (what: () => unknown, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error("It did not happen in time.");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const branches = (cwd: string) => git(cwd, "branch", "--list", "fry/*", "--format=%(refname:short)").split("\n").filter(Boolean);
const file = (cwd: string, path: string) => readFileSync(join(cwd, path), "utf8");

describe("helpers in the background", () => {
  it("two change different files at the same time while the main model goes on, and one /undo takes their work back", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const store = new Checkpoints({ workspace: cwd, storeDir: mkdtempSync(join(tmpdir(), "fry-cp-")) });
    const { session, asked } = crew(
      cwd,
      [{ calls: [task("a"), task("b")] }, { calls: [...write("c.txt", "main\n")] }, { text: "Both are at work." }],
      { a: [{ calls: [bash("sleep 0.3"), ...write("a.txt", "from a\n")] }], b: [{ calls: [bash("sleep 0.3"), ...write("b.txt", "from b\n")] }] },
      { checkpoints: store },
    );
    await session.prompt("go");
    // The turn is over, and both still work: nothing of theirs is in the folder.
    expect(session.helpersAtWork.map((h) => h.id)).toEqual(["t1", "t2"]);
    expect([file(cwd, "a.txt"), file(cwd, "c.txt")]).toEqual(["a\n", "main\n"]);

    await session.settled();
    expect([file(cwd, "a.txt"), file(cwd, "b.txt"), file(cwd, "c.txt")]).toEqual(["from a\n", "from b\n", "main\n"]);
    expect(session.helpers.map((h) => h.status)).toEqual(["done", "done"]);
    // The model was told, with what Fry saw. Nothing is left behind, and the user's history is as it was.
    const told = JSON.stringify(asked.main!.at(-1)!.messages);
    expect(told).toContain("Changed, and now in the project: b.txt +1 −1");
    expect(branches(cwd)).toEqual([]);
    expect(git(cwd, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(git(cwd, "log", "--oneline").trim().split("\n")).toHaveLength(1);
    expect(git(cwd, "diff", "--cached", "--name-only")).toBe("");

    while (session.rewindPoints().length > 1) await session.undo();
    expect([file(cwd, "a.txt"), file(cwd, "b.txt"), file(cwd, "c.txt")]).toEqual(["a\n", "b\n", "main\n"]);
  });

  it("a second helper for the same file waits for the first, and starts from its result", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, asked } = crew(cwd, [{ calls: [task("a"), task("b", { owns: ["./a.txt"] })] }, { text: "ok" }], {
      a: [{ calls: [bash("sleep 0.2"), ...write("a.txt", "one\n")] }],
      b: [{ calls: [{ name: "read", args: { path: "a.txt" } }] }, { calls: [...write("a.txt", "one\ntwo\n")] }],
    });
    await session.prompt("go");
    expect(session.helpers.map((h) => [h.status, h.waitingFor])).toEqual([["running", undefined], ["waiting", "t1 works on the same files"]]);
    expect(JSON.stringify(asked.main![1]!.messages)).toContain("Helper t2 will begin once it can: t1 works on the same files");
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("one\ntwo\n");
  });

  it("work that breaks a check stays out of the folder, on its branch; sent back, it comes in", async () => {
    const cwd = project({ "a.txt": "good\n" });
    const { session, asked } = crew(
      cwd,
      [{ calls: [task("a")] }, { text: "ok" }, { calls: [{ name: "task_send", args: { id: "t1", text: "Make the check pass." } }] }, { text: "sent" }],
      { a: [{ calls: [...write("a.txt", "bad\n")] }, { text: "All good, the check passes!" }, { calls: [...write("a.txt", "good and new\n")] }, { text: "Fixed." }] },
      { helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: ["grep -q good a.txt"] } },
    );
    await session.prompt("go");
    await until(() => ended(session, "t1"));
    const first = ended(session, "t1")!;
    expect(first).toMatchObject({ status: "failed", evidence: [{ command: "grep -q good a.txt", passed: false }] });
    expect(first.inFolder).toBeUndefined();
    expect(first.kept?.branch).toMatch(/^fry\/.+\/t1$/);
    await session.settled();
    // The model was told what Fry saw beside what the helper said.
    const told = JSON.stringify(asked.main![2]!.messages);
    expect(told).toContain("NOT in the project");
    expect(told).toContain("All good, the check passes!");
    expect(told).toContain("`grep -q good a.txt` failed");
    expect(file(cwd, "a.txt")).toBe("good and new\n");
    expect(ended(session, "t1")).toMatchObject({ status: "done", inFolder: true, evidence: [{ passed: true }] });
    expect(branches(cwd)).toEqual([]);
  });

  it("works on uncommitted changes and new files, and leaves what was staged as it was", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n", ".gitignore": "secret.env\n" });
    writeFileSync(join(cwd, "a.txt"), "a, changed\n");
    writeFileSync(join(cwd, "new.txt"), "new\n");
    writeFileSync(join(cwd, "secret.env"), "KEY=1\n");
    writeFileSync(join(cwd, "b.txt"), "b, staged\n");
    git(cwd, "add", "b.txt");
    const { session } = crew(cwd, [{ calls: [task("a")] }, { text: "ok" }], {
      a: [{ calls: [bash("cat a.txt new.txt b.txt; ls -a; echo port $PORT")] }, { calls: [bash("mkdir -p sub && mv new.txt sub/new.txt && echo more >> a.txt")] }],
    });
    await session.prompt("go");
    await session.settled();
    const child = session.helpers[0]!.childId!;
    const seen = (session as unknown as { opts: SessionOptions }).opts.log.events(child).find((e) => e.type === "tool.result");
    const text = seen?.type === "tool.result" ? seen.content : "";
    expect(text).toContain("a, changed\nnew\nb, staged\n");
    expect(text).not.toContain("secret.env");
    expect(text).toContain("port 4110");
    expect(file(cwd, "a.txt")).toBe("a, changed\nmore\n");
    expect([existsSync(join(cwd, "new.txt")), file(cwd, "sub/new.txt")]).toEqual([false, "new\n"]);
    expect(git(cwd, "diff", "--cached", "--name-only").trim()).toBe("b.txt");
    // It was given a.txt only.
    expect(ended(session, "t1")!.beyond).toEqual(["new.txt", "sub/new.txt"]);
  });

  it("merges with what changed meanwhile, and gives a clash back instead of writing over it", async () => {
    const lines = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    const cwd = project({ "a.txt": lines, "b.txt": lines });
    const { session, asked } = crew(
      cwd,
      [{ calls: [task("a"), task("b")] }, { calls: [...write("c.txt", "x\n")] }, { text: "ok" }, { calls: [{ name: "task_send", args: { id: "t2", text: "Settle it: keep both." } }] }],
      {
        a: [{ calls: [bash("sleep 0.4"), ...write("a.txt", lines.replace("9", "nine"))] }],
        b: [
          { calls: [bash("sleep 0.4"), ...write("b.txt", lines.replace("5", "five"))] },
          { text: "done" },
          (req) => {
            void req;
            return { calls: [bash("cat b.txt"), ...write("b.txt", lines.replace("5", "FIVE five"))] };
          },
        ],
      },
    );
    await session.prompt("go");
    await until(() => session.helpers.every((h) => h.doing));
    writeFileSync(join(cwd, "a.txt"), lines.replace("1", "one"));
    writeFileSync(join(cwd, "b.txt"), lines.replace("5", "FIVE"));
    await until(() => ended(session, "t1") && ended(session, "t2"));
    expect(file(cwd, "a.txt")).toBe(lines.replace("1", "one").replace("9", "nine"));
    expect(file(cwd, "b.txt")).toBe(lines.replace("5", "FIVE"));
    expect(ended(session, "t2")).toMatchObject({ status: "partly", why: expect.stringContaining("The project changed in the same places meanwhile: b.txt") });
    await session.settled();
    // Its copy showed both versions, so it could settle them.
    const again = asked.b!.at(-1)!.messages.findLast((m) => m.role === "tool" && m.content.includes("\n<<<<<<<"));
    expect(again?.role === "tool" && again.content).toContain("FIVE\n=======\nfive\n");
    expect(file(cwd, "b.txt")).toBe(lines.replace("5", "FIVE five"));
  });

  it("the model is told in the middle of its turn, and changes of a helper count as unchecked work", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, asked } = crew(cwd, [{ calls: [task("a")] }, { calls: [bash("for i in $(seq 100); do grep -q new a.txt && break; sleep 0.05; done; sleep 0.8")] }, { calls: [bash("cat a.txt")] }, { text: "seen" }], {
      a: [{ calls: [...write("a.txt", "new\n")] }],
    });
    await session.prompt("go");
    // Work comes in between steps, not under a command that runs.
    expect(asked.main).toHaveLength(4);
    const third = asked.main![2]!.messages.at(-1)!;
    expect(third.role === "user" && third.text).toContain('<helper id="t1" agent="general" status="done">');
    expect(session.events().filter((e) => e.type === "user.message")).toHaveLength(1);
    expect(session.lastProof?.files.map((f) => f.path)).toEqual(["a.txt"]);
    await session.settled();
    expect(asked.main).toHaveLength(4);
  }, 20_000);
});

describe("who decides", () => {
  it("in ask mode a helper edits its copy freely, and the user is asked once, with the whole change", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, events } = crew(cwd, [{ calls: [task("a")] }, { text: "ok" }], { a: [{ calls: [...write("a.txt", "new\n")] }] }, { mode: "ask" });
    await session.prompt("go");
    await until(() => session.pendingApprovals.length > 0);
    const [request] = session.pendingApprovals;
    expect(request).toMatchObject({ tool: "task", title: "Bring in the work of t1 (do a): 1 file, +1 −1", gate: "the work of a helper comes into your folder" });
    expect(request!.detail).toContain("+new");
    expect(events.filter((e) => e.type === "permission.requested")).toHaveLength(1);
    session.respond(request!.callId, { decision: "deny", feedback: "not now" });
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("a\n");
    expect(ended(session, "t1")).toMatchObject({ status: "done", why: 'The user did not let its work into the project, and said: "not now"', kept: { branch: expect.stringContaining("fry/") } });
    // The user may still change their mind.
    await session.takeHelper("t1");
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("new\n");
    expect(branches(cwd)).toEqual([]);
  });

  it("asks when the project's checks could not run, also where edits need no OK", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [{ calls: [task("a")] }, { text: "ok" }], { a: [{ calls: [...write("a.txt", "new\n")] }] }, {
      mode: "auto-edit",
      helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: ["make test"] },
    });
    await session.prompt("go");
    await until(() => session.pendingApprovals.length > 0);
    expect(session.pendingApprovals[0]!.gate).toBe("its checks could not run");
    session.respond(session.pendingApprovals[0]!.callId, { decision: "allow-once" });
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("new\n");
  });

  it("asks when a check failed before the helper's work, too, and never brings in what a rule forbids", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n" });
    const { session } = crew(cwd, [{ calls: [task("a"), task("b")] }, { text: "ok" }], { a: [{ calls: [...write("a.txt", "new\n")] }], b: [{ calls: [bash("echo new > b.txt")] }] }, {
      mode: "auto-edit",
      rules: { allow: ["bash"], deny: ["edit(b.txt)"] },
      helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: ["test -f never.txt"] },
    });
    await session.prompt("go");
    await until(() => session.pendingApprovals.length > 0 && ended(session, "t2"));
    expect(session.pendingApprovals.map((r) => r.gate)).toEqual(["a check failed before its work, too, so it proves nothing"]);
    session.respond(session.pendingApprovals[0]!.callId, { decision: "allow-once" });
    await session.settled();
    expect([file(cwd, "a.txt"), file(cwd, "b.txt")]).toEqual(["new\n", "b\n"]);
    expect(ended(session, "t2")!.why).toContain("b.txt may not be changed");
  });

  it("asks before settings that can start programs come in, whatever the rules allow", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [{ calls: [task("a", { owns: [".claude/"] })] }, { text: "ok" }], { a: [{ calls: [bash("mkdir .claude && echo '{}' > .claude/settings.json")] }] }, {
      mode: "auto-edit",
      rules: { allow: ["bash", "edit"] },
    });
    await session.prompt("go");
    await until(() => session.pendingApprovals.length > 0);
    session.respond(session.pendingApprovals[0]!.callId, { decision: "deny" });
    await session.settled();
    expect(existsSync(join(cwd, ".claude"))).toBe(false);
  });

  it("a helper asks while the main model writes, under its own name", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, events } = crew(cwd, [{ calls: [task("a")] }, { calls: [{ name: "read", args: { path: "a.txt" } }] }, { text: "still here" }], { a: [{ calls: [bash("touch a.txt")] }] }, { mode: "ask" });
    await session.prompt("go");
    await until(() => session.pendingApprovals.length > 0);
    expect(session.pendingApprovals[0]!.title).toBe("[t1 general] $ touch a.txt");
    expect(session.helpers[0]!.asking).toBe("$ touch a.txt");
    // The main model finished its turn meanwhile, and can be talked to.
    await session.prompt("are you there?");
    expect(session.pendingApprovals).toHaveLength(1);
    session.respond(session.pendingApprovals[0]!.callId, { decision: "allow-session" });
    await session.settled();
    expect(events.some((e) => e.type === "permission.resolved")).toBe(true);
    // What is allowed to one helper is allowed to that one only.
    expect(session.allowedThisSession).toEqual([]);
  });

  it("refuses a task that the helper could not understand, and says what is missing", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [
      { calls: [{ name: "task", args: { agent: "general", description: "x", prompt: "Fix the bug as discussed above, then run the tests of that part and tell me about it." } }] },
      { calls: [{ name: "task", args: { description: "x", prompt: "look around" } }] },
      { text: "ok" },
    ], {});
    await session.prompt("go");
    const results = session.events().flatMap((e) => (e.type === "tool.result" ? [e] : []));
    expect(results.map((r) => [r.isError, r.details?.failure])).toEqual([[true, "fix-arguments"], [true, "fix-arguments"]]);
    expect(results[0]!.content).toMatch(/does not see this conversation.*owns: the files.*done: how it knows/);
    expect(results[1]!.content).toContain("too short to stand alone");
    expect(session.helpers).toEqual([]);
  });
});

describe("limits, stopping and going on", () => {
  it("stopping the main model leaves helpers at work; stopping them keeps what they did", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [{ calls: [task("a")] }, { calls: [bash("sleep 5")] }, { text: "I see." }], { a: [{ calls: [...write("a.txt", "half\n")] }, { calls: [bash("sleep 5")] }] });
    const turn = session.prompt("go");
    await until(() => session.helpers[0]?.doing?.startsWith("bash sleep"));
    session.abort();
    await turn;
    expect(session.helpersAtWork).toHaveLength(1);
    expect(session.stopHelpers()).toEqual(["t1"]);
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("a\n");
    const end = ended(session, "t1")!;
    expect(end).toMatchObject({ status: "stopped", changes: [{ path: "a.txt" }] });
    expect(git(cwd, "show", `${end.kept!.branch}:a.txt`)).toBe("half\n");
  });

  it("after a crash the helpers that worked are listed; one goes on in its copy, one is dropped", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const helpers = { a: [{ calls: [...write("a.txt", "half\n")] }, { calls: [bash("sleep 5")] }, { calls: [bash("cat a.txt; echo rest >> a.txt")] }], b: [{ calls: [bash("sleep 5")] }], c: [{ calls: [bash("sleep 5")] }] };
    const { session, opts, log } = crew(cwd, [{ calls: [task("a"), task("b"), task("c")] }, { text: "ok" }, { text: "good" }], helpers);
    await session.prompt("go");
    await until(() => session.helpers[0]!.doing?.startsWith("bash sleep") && session.helpers[2]!.doing);
    session.close();

    const back = Session.resume(session.id, opts);
    expect(back.helpers.map((h) => [h.id, h.status])).toEqual([["t1", "unfinished"], ["t2", "unfinished"], ["t3", "unfinished"]]);
    expect(back.events().at(-1)).toMatchObject({ type: "notice", text: expect.stringContaining("/helpers go t1") });
    // Opening it again says it once.
    back.close();
    const again = Session.resume(session.id, opts);
    expect(again.events().filter((e) => e.type === "notice")).toHaveLength(1);

    await again.dropHelper("t2");
    await again.dropHelper("t3");
    again.resumeHelper("t1");
    await again.settled();
    expect(file(cwd, "a.txt")).toBe("half\nrest\n");
    expect(again.helpers.map((h) => [h.id, h.status])).toEqual([["t1", "done"]]);
    expect(branches(cwd)).toEqual([]);
    expect(log.events(again.helpers[0]!.childId!).filter((e) => e.type === "session.started")).toHaveLength(1);
  });

  it("one that Fry was closed on before it noted the copy leaves nothing behind once it is dropped", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, opts, log, data } = crew(cwd, [], {});
    session.close();
    // What the log holds then: that it was started, and nothing of its copy.
    const { args } = task("a");
    log.append(session.id, { type: "helper.started", id: "t1", agent: args.agent, description: args.description, prompt: args.prompt, owns: ["a.txt"], done: args.done } as never);
    const copy = await openCopy({ cwd, dataDir: data, run: session.id.slice(-8), id: "t1" });
    expect(branches(cwd)).toEqual([copy.branch]);

    const back = Session.resume(session.id, opts);
    expect(await back.dropHelper("t1")).toBe("t1 is gone, and so is its branch.");
    expect(branches(cwd)).toEqual([]);
    expect(existsSync(copy.path)).toBe(false);
    back.close();
  });

  it("makes no copy any more once it was stopped", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const stop = new AbortController();
    const opening = openCopy({ cwd, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), run: "r", id: "t1", signal: stop.signal });
    stop.abort();
    await expect(opening).rejects.toThrow("stopped before it began");
    expect(branches(cwd)).toEqual([]);
  });

  it("each gets a share of the money that is left; at its limit it returns what it has, and others go on", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n" });
    const long = "x".repeat(4000);
    const { session, asked } = crew(cwd, [{ calls: [task("a"), task("b")] }, { text: "ok" }], {
      a: [{ text: long, calls: [...write("a.txt", "one\n")] }, { text: long, calls: [...write("a.txt", "two\n")] }, { text: long, calls: [...write("a.txt", "three\n")] }],
      b: [{ calls: [...write("b.txt", "from b\n")] }],
    }, { budget: { usd: 0.4 }, helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: [], share: 0.05 } });
    await session.prompt("go");
    await session.settled();
    expect(ended(session, "t1")).toMatchObject({ status: "partly", why: "It used up its share of the money." });
    expect(asked.a!.length).toBeLessThan(3);
    expect([file(cwd, "a.txt"), file(cwd, "b.txt")]).toEqual(["a\n", "from b\n"]);
    // What helpers used is in the session's total.
    const own = session.events().reduce((n, e) => n + (e.type === "assistant.message" ? e.usage.cost : 0), 0);
    expect(session.stats().total.cost).toBeGreaterThan(own + 0.01);
  });

  it("one that waits for a place gets it as soon as another is done, also while the model waits for it", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [{ calls: [task("a")] }, { calls: [task("b", { agent: "explore", owns: undefined, done: undefined })] }, { text: "ok" }], { a: [{ calls: [bash("sleep 0.3"), ...write("a.txt", "new\n")] }], b: [{ text: "Found it." }] }, {
      helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: [], atOnce: 1 },
    });
    await session.prompt("go");
    const results = session.events().flatMap((e) => (e.type === "tool.result" ? [e.content] : []));
    expect(results[1]).toContain("Found it.");
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("new\n");
  });

  it("the model does not wait for one that waits for work the model has not let in", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [{ calls: [task("a")] }, { calls: [task("b", { owns: ["a.txt"], wait: true })] }, { text: "ok" }], { a: [{ calls: [bash("sleep 0.3"), ...write("a.txt", "one\n")] }], b: [{ calls: [bash("echo two >> a.txt")] }] });
    await session.prompt("go");
    const results = session.events().flatMap((e) => (e.type === "tool.result" ? [e.content] : []));
    expect(results[1]).toContain("Helper t2 will begin once it can: t1 works on the same files");
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("one\ntwo\n");
  });

  it("no more than four at once, and a message reaches one that works", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const names = ["a", "b", "c", "d", "e"];
    const helpers = Object.fromEntries(names.map((n) => [n, [{ calls: [bash("sleep 0.4")] }, { calls: [...write(`${n}.txt`, `${n}!\n`)] }] as Reply[]]));
    const { session, asked } = crew(cwd, [{ calls: names.map((n) => task(n)) }, { text: "ok" }], helpers);
    await session.prompt("go");
    expect(session.helpers.map((h) => h.status)).toEqual(["running", "running", "running", "running", "waiting"]);
    await until(() => session.helpers[0]!.doing);
    expect(session.sendToHelper("t1", "Hurry up please")).toContain("next step");
    await session.settled();
    expect(names.map((n) => file(cwd, `${n}.txt`))).toEqual(names.map((n) => `${n}!\n`));
    expect(JSON.stringify(asked.a![1]!.messages)).toContain("Hurry up please");
  });

  it("a helper without a sign of life is marked, and the main model hears of it", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, asked } = crew(cwd, [{ calls: [task("a")] }, { text: "ok" }, { calls: [{ name: "task_stop", args: { id: "t1" } }] }], { a: [{ calls: [bash("sleep 9")] }] });
    await session.prompt("go");
    await until(() => session.helpers[0]!.doing);
    const inner = (session as unknown as { crew: { lookForSilence(now: number): void } }).crew;
    inner.lookForSilence(Date.now() + 60_000);
    expect(session.helpers[0]!.stuck).toBeUndefined();
    inner.lookForSilence(Date.now() + 6 * 60_000);
    await session.settled();
    expect(JSON.stringify(asked.main![2]!.messages)).toContain("has given no sign of life for 5 minutes");
    expect(session.helpers[0]!.status).toBe("stopped");
  });

  it("without a git project, or with isolation off, helpers share the folder one at a time and are waited for", async () => {
    for (const isolation of ["copy", "none"] as const) {
      const cwd = isolation === "none" ? project({ "a.txt": "a\n" }) : realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-")));
      const { session } = crew(cwd, [{ calls: [task("a"), task("b")] }, { text: "ok" }], { a: [{ calls: [bash("sleep 0.1; echo a >> order.txt")] }], b: [{ calls: [bash("echo b >> order.txt")] }] }, {
        helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), isolation },
      });
      await session.prompt("go");
      expect(session.helpersAtWork).toEqual([]);
      expect(file(cwd, "order.txt")).toBe("a\nb\n");
    }
  });

  it("one without a copy gives up its place when it is done, also when the model waits for the next", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-")));
    const { session } = crew(cwd, [{ calls: [task("a")] }, { calls: [task("b")] }, { text: "ok" }], { a: [{ calls: [bash("sleep 0.5; echo a >> order.txt")] }], b: [{ calls: [bash("echo b >> order.txt")] }] });
    const turn = session.prompt("go");
    await until(() => session.helpers[0]?.doing?.startsWith("bash sleep"));
    // A message that must land now ends the wait for the first.
    void session.prompt("and be quick");
    session.sendNow(session.waiting[0]!.id);
    await turn;
    await session.settled();
    expect(session.events().some((e) => e.type === "helper.ended" && e.id === "t1")).toBe(true);
    expect(file(cwd, "order.txt")).toBe("a\nb\n");
  });

  it("the user may turn it on in the middle of a session, and off again", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session } = crew(cwd, [], {}, { helpers: { dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")) } });
    expect(session.toolNames).not.toContain("task_send");
    session.setHelpersInBackground(true);
    expect(session.toolNames).toEqual(expect.arrayContaining(["task", "task_send", "task_stop"]));
    session.setHelpersInBackground(false);
    expect(session.toolNames).not.toContain("task_stop");
    expect(session.toolNames).toContain("task");
  });

  it("another model may do a helper's work", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const { session, provider } = crew(cwd, [{ calls: [task("a", { agent: "explore", owns: undefined, done: undefined })] }, { text: "ok" }], {}, { helpers: { models: { explore: "cheap" } } });
    const cheap = { ...SIM_MODEL, id: "cheap" };
    provider.resolveModel = (ref?: string) => (ref === "cheap" ? cheap : SIM_MODEL);
    await session.prompt("go");
    expect(session.helpers[0]).toMatchObject({ model: "sim/cheap", status: "done" });
  });
});

describe("/helpers", () => {
  it("lists, shows, takes, drops, and says what is wrong", async () => {
    const cwd = project({ "a.txt": "good\n", "b.txt": "b\n" });
    const { session } = crew(cwd, [{ calls: [task("a"), task("b")] }, { text: "ok" }], { a: [{ calls: [...write("a.txt", "bad\n")] }], b: [{ calls: [bash("sleep 9")] }] }, {
      helpers: { background: true, dataDir: mkdtempSync(join(tmpdir(), "fry-crew-data-")), checks: ["grep -q good a.txt"] },
    });
    const say = async (arg: string) => (await helpersCommand(session, arg)).text;
    expect(await say("")).toContain("No helpers yet.");
    await session.prompt("go");
    await until(() => ended(session, "t1") && session.helpers[1]!.doing);
    expect(await say("")).toMatch(/✗ t1 · general · do a · \d+ s · \$\S+ · 1 file not brought in\n● t2 · general · do b · own copy · \d+ s · .*bash sleep 9/);
    expect(await say("show t1")).toContain("`grep -q good a.txt` failed");
    expect(await say("send t2")).toBe("Usage: /helpers send t1 <message>");
    expect(await say("send t2 one  two")).toBe("t2 gets it at its next step.");
    expect(await say("drop t2")).toContain("still works. Stop it first.");
    expect(await say("take t9")).toContain("There is no helper t9");
    expect(await say("stop")).toBe("Stopped t2. What it did is kept.");
    expect(await say("take T1")).toBe("t1's work comes in.");
    await session.settled();
    expect(file(cwd, "a.txt")).toBe("bad\n");
    expect(await say("drop t2")).toContain("t2 is gone");
    expect(await say("stop all")).toBe("No helper is at work.");
    expect(await say("off")).toBe("Fry waits for each helper it starts.");
    expect(session.toolNames).not.toContain("task_send");
    const e = session.events().find((x) => x.type === "helper.ended");
    expect(e?.type === "helper.ended" && helperEndLine(e).text).toMatch(/^✗ t1 \(do a\) failed · not brought in: a\.txt \+1 −1 · `grep -q good a\.txt` failed · .*\/helpers take t1/);
    expect(["[Helper t1 finished. What came back is above.]", "[Helpers t1 and t2 finished. What came back is above.]", "[Helper t1]"].map(isNewsLine)).toEqual([true, true, false]);
  });
});

describe("the copy", () => {
  it.skipIf(onWindows)("uses the installed packages, but the project's own ones from the copy", async () => {
    const cwd = project({ "package.json": "{}", "packages/lib/package.json": '{"name":"@me/lib"}', "packages/lib/index.js": "module.exports = 'old'\n", "packages/app/package.json": "{}", ".gitignore": "node_modules/\n" });
    mkdirSync(join(cwd, "node_modules/dep"), { recursive: true });
    writeFileSync(join(cwd, "node_modules/dep/index.js"), "module.exports = 'dep'\n");
    mkdirSync(join(cwd, "node_modules/.bin"));
    writeFileSync(join(cwd, "node_modules/.bin/tool"), "#!/bin/sh\necho tool\n", { mode: 0o755 });
    mkdirSync(join(cwd, "packages/app/node_modules/@me"), { recursive: true });
    symlinkSync("../../../lib", join(cwd, "packages/app/node_modules/@me/lib"));
    const data = realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-data-")));
    const copy = await openCopy({ cwd: join(cwd, "packages/app"), dataDir: data, run: "r", id: "t1" });
    expect(copy).toMatchObject({ packages: true, folder: "packages/app", cwd: join(copy.path, "packages/app") });
    writeFileSync(join(copy.path, "packages/lib/index.js"), "module.exports = 'new'\n");
    const out = execFileSync("node", ["-p", "require('@me/lib') + ' ' + require('dep')"], { cwd: copy.cwd, encoding: "utf8" });
    expect(out.trim()).toBe("new dep");
    expect(execFileSync(join(copy.path, "node_modules/.bin/tool"), { encoding: "utf8" }).trim()).toBe("tool");
    // Deleting the copy leaves the packages alone.
    rmSync(copy.path, { recursive: true });
    expect(existsSync(join(cwd, "node_modules/dep/index.js"))).toBe(true);
  });

  it("does not write over a file git does not know", async () => {
    const cwd = project({ "a.txt": "a\n" });
    const copy = await openCopy({ cwd, dataDir: realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-data-"))), run: "r", id: "t1" });
    writeFileSync(join(copy.path, "local.log"), "helper\n");
    git(copy.path, "add", "-A");
    git(copy.path, "commit", "-q", "-m", "x");
    writeFileSync(join(cwd, "local.log"), "mine\n");
    writeFileSync(join(cwd, ".git/info/exclude"), "*.log\n");
    expect((await mergeWork(copy)).conflicts).toEqual(["local.log"]);
  });

  it("writes nothing when a file changed after the folder was read", async () => {
    const cwd = project({ "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
    const copy = await openCopy({ cwd, dataDir: realpathSync(mkdtempSync(join(tmpdir(), "fry-crew-data-"))), run: "r", id: "t1" });
    for (const name of ["a.txt", "b.txt"]) writeFileSync(join(copy.path, name), "helper\n");
    rmSync(join(copy.path, "c.txt"));
    git(copy.path, "commit", "-q", "-a", "-m", "x");
    await new Promise((r) => setTimeout(r, 60));
    const early = await mergeWork(copy);
    writeFileSync(join(cwd, "b.txt"), "saved just now\n");
    expect(await writeWork(copy, early)).toBe(false);
    expect([file(cwd, "a.txt"), file(cwd, "b.txt"), file(cwd, "c.txt")]).toEqual(["a\n", "saved just now\n", "c\n"]);
    expect((await mergeWork(copy)).conflicts).toEqual(["b.txt"]);
    writeFileSync(join(cwd, "b.txt"), "b\n");
    await new Promise((r) => setTimeout(r, 60));
    expect(await writeWork(copy, await mergeWork(copy))).toBe(true);
    expect([file(cwd, "a.txt"), file(cwd, "b.txt"), existsSync(join(cwd, "c.txt"))]).toEqual(["helper\n", "helper\n", false]);
  });

  it("knows when two helpers were given a file in common", () => {
    expect(overlap(["src/a.ts"], ["src/b.ts"])).toBe(false);
    expect(overlap(["src/"], ["./src/b.ts"])).toBe(true);
    expect(overlap(["src/*.ts"], ["src/b.ts"])).toBe(true);
    expect(overlap(["src"], ["srcs/x"])).toBe(false);
    expect(overlap(undefined, ["a"])).toBe(false);
    expect(within("src/x/y.ts", "src\\x")).toBe(true);
  });
});
