import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AgentBackendHost,
  type AgentSpec,
  builtinTools,
  EventLog,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  Redactor,
  type StreamEvent,
  type StreamRequest,
} from "../src/index.js";
import { GATE_TOOL, type ManagerResult, runManager, TaskBoard, type WorkflowEvent, type WorkflowHost } from "../src/workflows/index.js";

// ── fakes ──

const MODEL: ModelInfo = { provider: "test", id: "fry", name: "fry", contextWindow: 100_000, maxOutput: 8_000, reasoning: false };

/** A Fry model that answers every request with `respond`'s text. */
class TextProvider implements ModelProvider {
  readonly requests: string[] = [];
  constructor(private readonly respond: (user: string) => string) {}
  listModels(): ModelInfo[] {
    return [MODEL];
  }
  resolveModel(ref: string): ModelInfo | undefined {
    return ref === "fry" || ref === modelRef(MODEL) ? MODEL : undefined;
  }
  async isConfigured(): Promise<boolean> {
    return true;
  }
  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    const user = req.messages.flatMap((m) => (m.role === "user" ? [m.text] : [])).join("\n");
    this.requests.push(user);
    const text = this.respond(user);
    yield { type: "text", delta: text };
    yield { type: "done", result: { parts: [{ type: "text", text }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01 }, stopReason: "stop" } };
  }
}

/** External agents that "edit" their worktree directly with fs and reply with text. */
function fakeAgents(behaviours: Record<string, (cwd: string, prompt: string) => string | Promise<string>>) {
  const prompts: { agent: string; cwd: string; text: string }[] = [];
  const specs: AgentSpec[] = Object.keys(behaviours).map((id) => ({ id, name: `Fake ${id}`, command: "fake-agent", args: [], source: "config", status: "ready" }));
  const host: AgentBackendHost = {
    list: () => specs,
    get: (id) => specs.find((s) => s.id === id),
    async open(o) {
      return {
        agentId: o.agentId,
        agentSessionId: `fake-${o.agentId}`,
        async prompt(content, signal) {
          const text = content.map((c) => c.text).join("\n");
          prompts.push({ agent: o.agentId, cwd: o.cwd, text });
          const aborted = new Promise<undefined>((r) => signal?.addEventListener("abort", () => r(undefined), { once: true }));
          const reply = await Promise.race([Promise.resolve(behaviours[o.agentId]!(o.cwd, text)), aborted]);
          if (reply === undefined) return { stopReason: "cancelled" as const };
          o.callbacks.update({ type: "text", delta: reply });
          return { stopReason: "end_turn" as const };
        },
        async close() {},
      };
    },
  };
  return { host, prompts };
}

function gitRepo(): { repo: string; data: string; git: (...args: string[]) => string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fry-mgr-")));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return { repo, data: join(root, "data"), git };
}

function makeHost(repo: string, data: string, agents: AgentBackendHost | undefined, respond: (user: string) => string = () => "ok", over: Partial<WorkflowHost> = {}) {
  const log = new EventLog(":memory:");
  const provider = new TextProvider(respond);
  const host: WorkflowHost = {
    log,
    cwd: repo,
    base: { provider, version: "test", snapshot: () => ({}), instructions: false, spillRoot: join(data, "spill"), redactor: new Redactor({}) },
    defaultModel: MODEL,
    resolveModel: (ref) => provider.resolveModel(ref),
    tools: builtinTools(),
    agents: [],
    mode: "full",
    dataDir: data,
    ...(agents ? { agentBackends: agents } : {}),
    ...over,
  };
  return { host, log, provider };
}

const writer = (file: string, reply: string) => (cwd: string) => {
  writeFileSync(join(cwd, file), `${file}\n`);
  return reply;
};

describe("manager mode", () => {
  it("delegates two tasks to two agents, verifies both, merges only the passing one and keeps the failing branch", async () => {
    const { repo, data, git } = gitRepo();
    const { host: agents, prompts } = fakeAgents({ alpha: writer("good.txt", "added good.txt"), beta: writer("bad.txt", "added bad.txt, all done!") });
    const { host, log } = makeHost(repo, data, agents);
    const run = runManager(host, {
      goal: "add two files",
      tasks: [{ title: "Add good file", instructions: "Create good.txt", files: ["good.txt"] }, "Add bad file"],
      agents: ["acp:alpha", "beta"],
      checks: ["test ! -e bad.txt"],
      retries: 1,
    });
    const events: WorkflowEvent[] = [];
    run.subscribe((e) => events.push(e));
    const result = await run.done;
    expect(result.status).toBe("done");
    const out = result.output as ManagerResult;

    // Both were verified; only the first passed.
    const verified = log.events(run.id).flatMap((e) => (e.type === "task.verified" ? [[e.task, e.passed]] : []));
    expect(verified).toEqual(expect.arrayContaining([["t1", true], ["t2", false]]));
    expect(out.tasks.map((t) => [t.id, t.agent, t.status])).toEqual([
      ["t1", "acp:alpha", "merged"],
      ["t2", "beta", "failed"],
    ]);
    expect(out.merged).toBe(1);
    expect(out.failed).toBe(1);

    // The passing task is merged into main with --no-ff, as the user.
    expect(readFileSync(join(repo, "good.txt"), "utf8")).toBe("good.txt\n");
    expect(existsSync(join(repo, "bad.txt"))).toBe(false);
    expect(git("log", "-1", "--format=%s|%an").trim()).toBe("fry: merge Add good file|Test User");
    expect(git("log", "-1", "--format=%s|%an", "HEAD^2").trim()).toBe("fry: Add good file|Test User");
    expect(git("rev-list", "--parents", "-n1", "HEAD").trim().split(" ")).toHaveLength(3);
    const merged = log.events(run.id).find((e) => e.type === "task.merged");
    expect(merged).toMatchObject({ task: "t1", commit: git("rev-parse", "HEAD").trim() });

    // The failing branch is kept with its work; worktrees are gone; the merged branch is deleted.
    const t2 = out.tasks[1]!;
    expect(git("for-each-ref", "--format=%(refname:short)", "refs/heads/fry/").trim()).toBe(t2.branch);
    expect(git("show", `${t2.branch}:bad.txt`)).toBe("bad.txt\n");
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(log.events(run.id).filter((e) => e.type === "worktree.removed").map((e) => (e.type === "worktree.removed" ? e.merged : null))).toEqual([true, false]);

    // Beta was retried once with the failing check's output, and its claim counted for nothing.
    const betaPrompts = prompts.filter((p) => p.agent === "beta");
    expect(betaPrompts).toHaveLength(2);
    expect(betaPrompts[1]!.text).toContain("Your last attempt failed verification");
    expect(betaPrompts[1]!.text).toContain("the check `test ! -e bad.txt` failed");
    expect(out.tasks[1]!.attempts).toBe(2);
    expect(prompts.find((p) => p.agent === "alpha")!.cwd).toBe(join(data, "worktrees", "repo", `${out.tasks[0]!.branch.split("/")[1]}-t1-add-good-file`));
    expect(out.report).toMatch(/2 tasks: 1 merged, 0 passed but not merged, 1 failed/);

    // The task board followed along.
    const board = new TaskBoard();
    for (const e of events) board.apply(e);
    expect(board.rows().map((r) => [r.id, r.agent, r.status])).toEqual([
      ["t1", "acp:alpha", "merged"],
      ["t2", "beta", "failed"],
    ]);
    const rebuilt = TaskBoard.fromLog(log, run.id).rows();
    expect(rebuilt.map((r) => [r.id, r.title, r.status])).toEqual([
      ["t1", "Add good file", "merged"],
      ["t2", "Add bad file", "failed"],
    ]);
  });

  it("plans with the planner role, runs Fry's general agent by default and reviews each diff", async () => {
    const { repo, data } = gitRepo();
    const { host, provider } = makeHost(repo, data, undefined, (user) => {
      if (user.includes("Split this goal")) return '```json\n{"tasks":[{"title":"Only task","instructions":"do it","files":["x.txt"]}]}\n```';
      if (user.includes("Review another agent")) return '```json\n{"verdict":"fail","reasons":["it is wrong"]}\n```';
      return "I did nothing";
    });
    const run = runManager(host, { goal: "do one thing", review: true, retries: 0 });
    const result = await run.done;
    const out = result.output as ManagerResult;
    // A Fry worker that changes nothing fails before checks and review.
    expect(out.tasks).toEqual([expect.objectContaining({ id: "t1", title: "Only task", agent: "general", status: "failed", reasons: ["the agent made no changes"] })]);
    expect(provider.requests.some((r) => r.includes("Review another agent"))).toBe(false);
    expect(provider.requests[0]).toContain("Split this goal into independent tasks");
  });

  it("fails a task on the reviewer's verdict and on protected paths", async () => {
    const { repo, data } = gitRepo();
    const { host: agents } = fakeAgents({
      ok: writer("ok.txt", "done"),
      sneaky: (cwd) => {
        execFileSync("mkdir", ["-p", join(cwd, ".fry")]);
        writeFileSync(join(cwd, ".fry", "settings.json"), '{"mode":"full"}');
        return "done";
      },
    });
    const { host, log } = makeHost(repo, data, agents, (user) => (user.includes("Review another agent") ? '```json\n{"verdict":"fail","reasons":["missing tests"]}\n```' : "ok"));
    const run = runManager(host, { goal: "g", tasks: ["one", "two"], agents: ["ok", "sneaky"], review: true, retries: 0 });
    const out = (await run.done).output as ManagerResult;
    expect(out.tasks[0]).toMatchObject({ status: "failed", reasons: ["the reviewer failed it: missing tests"] });
    expect(out.tasks[0]!.verdict?.review).toMatchObject({ verdict: "fail", reasons: ["missing tests"], model: "test/fry" });
    expect(out.tasks[1]).toMatchObject({ status: "failed", reasons: ["it changed protected paths: .fry/settings.json"] });
    expect(log.events(run.id).find((e) => e.type === "task.verified" && e.task === "t1")).toMatchObject({ passed: false, review: { verdict: "fail" } });
    expect(existsSync(join(repo, "ok.txt"))).toBe(false);
  });

  it("asks before each merge outside full mode, and a declined merge keeps the branch", async () => {
    const { repo, data, git } = gitRepo();
    const { host: agents } = fakeAgents({ a: writer("a2.txt", "ok"), b: writer("b2.txt", "ok") });
    const { host } = makeHost(repo, data, agents, () => "ok", { mode: "auto-edit", base: { ...makeHost(repo, data, agents).host.base, rules: { allow: ["bash(test*)"] } } });
    const run = runManager(host, { goal: "g", tasks: ["first", "second"], agents: ["a", "b"], checks: ["test -e a.txt"] });
    const asked: string[] = [];
    run.subscribe((e) => {
      if (e.type === "permission.requested" && e.request.tool === GATE_TOOL) {
        asked.push(e.request.title);
        run.respond(e.request.callId, { decision: asked.length === 1 ? "allow-once" : "deny" });
      }
    });
    const out = (await run.done).output as ManagerResult;
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatch(/^Merge task t1 "first" \(a\) from fry\//);
    expect(asked[0]).toContain("Checks: ✓ test -e a.txt");
    expect(out.tasks.map((t) => t.status)).toEqual(["merged", "passed"]);
    expect(out.tasks[1]!.reasons).toEqual(["merge declined; the branch is kept"]);
    expect(git("for-each-ref", "--format=%(refname:short)", "refs/heads/fry/").trim()).toBe(out.tasks[1]!.branch);
  });

  it("re-runs checks after each merge and undoes a merge that breaks them", async () => {
    const { repo, data, git } = gitRepo();
    const { host: agents } = fakeAgents({ a: writer("b.txt", "ok"), b: writer("c.txt", "ok") });
    const { host } = makeHost(repo, data, agents);
    // Each worktree has two .txt files; main would have three after both merges.
    const run = runManager(host, { goal: "g", tasks: ["add b", "add c"], agents: ["a", "b"], checks: ['test "$(ls *.txt | wc -l)" -le 2'] });
    const out = (await run.done).output as ManagerResult;
    expect(out.tasks.map((t) => t.status)).toEqual(["merged", "failed"]);
    expect(out.tasks[1]!.reasons[0]).toMatch(/failed after merging; the merge was undone/);
    expect(existsSync(join(repo, "b.txt"))).toBe(true);
    expect(existsSync(join(repo, "c.txt"))).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("log", "-1", "--format=%s").trim()).toBe("fry: merge add b");
  });

  it("warns about a dirty checkout and refuses to merge, keeping the passing branches", async () => {
    const { repo, data, git } = gitRepo();
    writeFileSync(join(repo, "a.txt"), "local edit\n");
    const { host: agents } = fakeAgents({ a: writer("new.txt", "ok") });
    const { host } = makeHost(repo, data, agents);
    const run = runManager(host, { goal: "g", tasks: ["one"], agents: ["a"] });
    const warnings: string[] = [];
    run.subscribe((e) => e.type === "warning" && warnings.push(e.text));
    const out = (await run.done).output as ManagerResult;
    expect(warnings[0]).toMatch(/uncommitted changes \(a\.txt\)/);
    expect(out.tasks[0]).toMatchObject({ status: "passed", reasons: ["not merged: the main checkout has uncommitted changes"] });
    expect(out.dirty).toEqual(["a.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("local edit\n");
    expect(git("show", `${out.tasks[0]!.branch}:new.txt`)).toBe("new.txt\n");
  });

  it("resumes a stopped run without redoing finished tasks or recreating their worktrees", async () => {
    const { repo, data } = gitRepo();
    let betaCalls = 0;
    let betaStarted!: () => void;
    const started = new Promise<void>((r) => {
      betaStarted = r;
    });
    const { host: agents, prompts } = fakeAgents({
      alpha: writer("one.txt", "ok"),
      beta: (cwd) => {
        betaCalls++;
        if (betaCalls === 1) {
          betaStarted();
          return new Promise<string>(() => {});
        }
        return writer("two.txt", "ok")(cwd);
      },
    });
    const { host, log } = makeHost(repo, data, agents);
    const first = runManager(host, { goal: "g", tasks: ["one", "two"], agents: ["alpha", "beta"] });
    await started;
    for (let i = 0; i < 200 && !log.events(first.id).some((e) => e.type === "task.verified"); i++) await new Promise((r) => setTimeout(r, 10));
    first.abort();
    expect((await first.done).status).toBe("stopped");

    const second = runManager(host, { goal: "ignored on resume" }, { resumeRunId: first.id });
    const result = await second.done;
    expect(second.id).toBe(first.id);
    expect(result.status).toBe("done");
    expect((result.output as ManagerResult).tasks.map((t) => t.status)).toEqual(["merged", "merged"]);
    expect(prompts.filter((p) => p.agent === "alpha")).toHaveLength(1);
    expect(betaCalls).toBe(2);
    expect(log.events(first.id).filter((e) => e.type === "worktree.created")).toHaveLength(2);
    expect(existsSync(join(repo, "one.txt")) && existsSync(join(repo, "two.txt"))).toBe(true);
  });
});
