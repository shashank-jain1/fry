import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AgentBackendHost,
  type AgentDefinition,
  type AgentSpec,
  builtinTools,
  createModelResolver,
  EventLog,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  Redactor,
  type StreamEvent,
  type StreamRequest,
} from "../src/index.js";
import {
  applyInputs,
  BUILTIN_WORKFLOWS,
  describeRun,
  evaluate,
  ExprError,
  findWorkflows,
  GATE_TOOL,
  type LoopStep,
  type ParallelStep,
  type PromptStep,
  loadScriptWorkflow,
  loadWorkflow,
  parseWorkflow,
  render,
  renderDeep,
  startWorkflow,
  truthy,
  type WorkflowEvent,
  type WorkflowHost,
  WorkflowError,
} from "../src/workflows/index.js";

// ── a provider that records which model and tools each request got ──

interface Reply {
  text?: string;
  calls?: { name: string; args: Record<string, unknown> }[];
  cost?: number;
  /** Wait for this before answering; an abort ends the wait. */
  hold?: Promise<void>;
  /** Fail before any output with this error text. */
  fail?: string;
}

interface Recorded {
  model: string;
  tools: string[];
  system: string;
  user: string;
  sessionId: string;
}

const model = (id: string): ModelInfo => ({ provider: "test", id, name: id, contextWindow: 100_000, maxOutput: 8_000, reasoning: false });
const MODELS = [model("alpha"), model("beta"), model("gamma")];

/** Every user message of a request, joined: enough to tell which step is asking. */
const userText = (req: StreamRequest) => req.messages.flatMap((m) => (m.role === "user" ? [m.text] : [])).join("\n");
const hasToolResult = (req: StreamRequest) => req.messages.some((m) => m.role === "tool");

class RecordingProvider implements ModelProvider {
  readonly calls: Recorded[] = [];
  private seq = 0;
  constructor(public respond: (req: StreamRequest) => Reply) {}

  listModels(): ModelInfo[] {
    return MODELS;
  }

  resolveModel(ref: string): ModelInfo | undefined {
    return MODELS.find((m) => m.id === ref || modelRef(m) === ref);
  }

  async isConfigured(): Promise<boolean> {
    return true;
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamEvent> {
    this.calls.push({ model: req.model.id, tools: (req.tools ?? []).map((t) => t.name), system: req.system, user: userText(req), sessionId: req.sessionId });
    const reply = this.respond(req);
    const usage = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, cost: reply.cost ?? 0.001 };
    if (reply.hold) {
      await Promise.race([reply.hold, new Promise<void>((r) => req.signal?.addEventListener("abort", () => r(), { once: true }))]);
    }
    if (req.signal?.aborted) {
      yield { type: "done", result: { parts: [], usage, stopReason: "aborted" } };
      return;
    }
    if (reply.fail) {
      yield { type: "done", result: { parts: [], usage: { ...usage, cost: 0 }, stopReason: "error", error: reply.fail } };
      return;
    }
    const parts: ({ type: "text"; text: string } | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> })[] = [];
    if (reply.text) {
      parts.push({ type: "text", text: reply.text });
      yield { type: "text", delta: reply.text };
    }
    for (const call of reply.calls ?? []) {
      const part = { type: "toolCall" as const, id: `c${++this.seq}`, name: call.name, args: call.args };
      parts.push(part);
      yield { type: "toolcall", call: part };
    }
    yield { type: "done", result: { parts, usage, stopReason: reply.calls?.length ? "toolUse" : "stop" } };
  }
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "fry-wf-"));
}

function setup(respond: (req: StreamRequest) => Reply, over: Partial<WorkflowHost> = {}) {
  const cwd = tempDir();
  const log = new EventLog(":memory:");
  const provider = new RecordingProvider(respond);
  const host: WorkflowHost = {
    log,
    cwd,
    base: { provider, version: "test", snapshot: () => ({}), instructions: false, spillRoot: join(cwd, ".spill"), redactor: new Redactor({}) },
    defaultModel: MODELS[0]!,
    resolveModel: (ref) => provider.resolveModel(ref),
    tools: builtinTools(),
    agents: [],
    mode: "full",
    ...over,
  };
  return { cwd, log, provider, host };
}

function collect(run: { subscribe(l: (e: WorkflowEvent) => void): () => void }): WorkflowEvent[] {
  const seen: WorkflowEvent[] = [];
  run.subscribe((e) => seen.push(e));
  return seen;
}

const stepEvents = (log: EventLog, runId: string) =>
  log.events(runId).flatMap((e) => (e.type === "workflow.step" ? [`${e.path}:${e.status}`] : e.type === "workflow.finished" ? [`finished:${e.status}`] : []));

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ── expressions ──

describe("expressions", () => {
  const scope = {
    inputs: { n: 3, name: "fry", list: ["a", "b", "c"], flag: false, nested: { deep: { x: 1 } } },
    steps: { "fix-loop": { ok: true, output: { files: ["x.ts", "y.ts"] } }, test: { ok: false, output: "boom" } },
    item: "it",
  };

  it("reads paths with dots, hyphens and indices", () => {
    expect(evaluate("inputs.n", scope)).toBe(3);
    expect(evaluate("steps.fix-loop.output.files[1]", scope)).toBe("y.ts");
    expect(evaluate("steps.fix-loop.output.files.0", scope)).toBe("x.ts");
    expect(evaluate("inputs.list[inputs.n == 3 && 2]", scope)).toBe("c");
    expect(evaluate("inputs.list.length", scope)).toBe(3);
    expect(evaluate("inputs['name']", scope)).toBe("fry");
    expect(evaluate("item", scope)).toBe("it");
  });

  it("gives undefined for missing paths instead of failing", () => {
    expect(evaluate("inputs.nope", scope)).toBeUndefined();
    expect(evaluate("inputs.nope.deeper[3].x", scope)).toBeUndefined();
    expect(evaluate("steps.unknown.ok", scope)).toBeUndefined();
    expect(evaluate("nothing", scope)).toBeUndefined();
  });

  it("parses literals", () => {
    expect(evaluate("'single'", {})).toBe("single");
    expect(evaluate('"dou\\"ble"', {})).toBe('dou"ble');
    expect(evaluate("-2.5", {})).toBe(-2.5);
    expect(evaluate("true", {})).toBe(true);
    expect(evaluate("false", {})).toBe(false);
    expect(evaluate("null", {})).toBeNull();
  });

  it("follows precedence: ! over comparisons over && over ||", () => {
    expect(evaluate("true || false && false", {})).toBe(true);
    expect(evaluate("(true || false) && false", {})).toBe(false);
    expect(evaluate("!steps.test.ok && steps.fix-loop.ok", scope)).toBe(true);
    expect(evaluate("inputs.n > 2 == true", scope)).toBe(true);
    expect(evaluate("inputs.n >= 3 && inputs.n <= 3 && inputs.n != 4", scope)).toBe(true);
    expect(evaluate("inputs.n < 'x'", scope)).toBe(false);
    expect(evaluate("!!inputs.name", scope)).toBe(true);
    expect(evaluate("inputs.missing || 'default'", scope)).toBe("default");
    expect(evaluate("inputs.nested == inputs.nested", scope)).toBe(true);
    expect(evaluate("inputs.missing == null", scope)).toBe(true);
  });

  it("reports syntax errors with the expression text", () => {
    for (const bad of ["a ==", "a = b", "(a", "a b", "'open", "a.", "", "a & b", "f(x)"]) {
      expect(() => evaluate(bad, scope), bad).toThrow(ExprError);
    }
    expect(() => evaluate("inputs.n = 3", scope)).toThrow(/inputs\.n = 3/);
  });

  it("cannot reach code", () => {
    expect(evaluate("constructor.constructor", scope)).toBeUndefined();
    expect(evaluate("inputs.constructor.constructor", scope)).toBeUndefined();
    expect(evaluate("inputs.__proto__", scope)).toBeUndefined();
    expect(evaluate("inputs.name.constructor", scope)).toBeUndefined();
    expect(evaluate("inputs.list.map", scope)).toBeUndefined();
    expect(evaluate("inputs['__proto__']['constructor']", scope)).toBeUndefined();
  });

  it("renders templates", () => {
    expect(render("{{ inputs.list }}", scope)).toEqual(["a", "b", "c"]);
    expect(render("  {{ inputs.n }} ", scope)).toBe(3);
    expect(render("n={{ inputs.n }} list={{ inputs.list }} none={{ inputs.x }}", scope)).toBe('n=3 list=["a","b","c"] none=');
    expect(render("no braces", scope)).toBe("no braces");
    expect(render("{{ '}}' }}", scope)).toBe("}}");
    expect(renderDeep({ a: ["{{ inputs.n }}", "x{{ item }}"], b: 2 }, scope)).toEqual({ a: [3, "xit"], b: 2 });
    expect(() => render("{{ open", scope)).toThrow(ExprError);
  });

  it("has workflow truthiness", () => {
    expect(truthy([])).toBe(false);
    expect(truthy([0])).toBe(true);
    expect(truthy("")).toBe(false);
    expect(truthy(0)).toBe(false);
    expect(truthy({})).toBe(true);
  });
});

// ── schema ──

describe("workflow schema", () => {
  it("lists every problem with its YAML path", () => {
    const text = `
name: bad
steps:
  - id: a
    prompt: hi
  - id: a
    run: { tool: bash, args: { command: ls } }
  - id: c
    loop:
      max: 99
      steps:
        - id: inner
          prompt: x
          run: { tool: bash }
  - prompt: no id
  - id: e
    mode: sideways
    prompt: "{{ inputs.x == }}"
  - id: f
    foreach: "{{ steps.a.output }}"
  - id: g
    gate: { approval: ok, review: { prompt: x } }
  - id: h
    promt: typo
`;
    let error: WorkflowError | undefined;
    try {
      parseWorkflow(text, "/w/bad.yaml");
    } catch (e) {
      error = e as WorkflowError;
    }
    expect(error).toBeInstanceOf(WorkflowError);
    const problems = error!.problems;
    const has = (re: RegExp) => expect(problems.some((p) => re.test(p)), `${re} in\n${problems.join("\n")}`).toBe(true);
    has(/^steps\[1\]\.id: "a" is used by an earlier step/);
    has(/^steps\[2\]\.loop\.max: must be a whole number from 1 to 50/);
    has(/^steps\[2\]\.loop\.steps\[0\]: needs exactly one of prompt, run, parallel, foreach, loop, gate, workflow, routine, council, arena, architect \(found prompt, run\)/);
    has(/^steps\[3\]\.id: is required/);
    has(/^steps\[4\]\.mode: must be one of/);
    has(/^steps\[4\]\.prompt: Bad expression/);
    has(/^steps\[5\]\.step: is required/);
    has(/^steps\[6\]\.gate: needs exactly one of approval, run, review/);
    has(/^steps\[7\]: needs exactly one of/);
  });

  it("parses the spec's example and reports YAML errors", () => {
    const def = parseWorkflow(
      `name: fix-and-review
inputs:
  task: { type: string, required: true }
budget: { usd: 3 }
steps:
  - id: plan
    agent: explore
    model: sonnet
    prompt: "Plan: {{ inputs.task }}"
    output: { type: object, properties: { files: { type: array, items: { type: string } } }, required: [files] }
  - id: fix-loop
    loop:
      max: 3
      until: "{{ steps.test.ok }}"
      steps:
        - id: test
          run: { tool: bash, args: { command: "pnpm test" } }
        - id: fix
          if: "{{ !steps.test.ok }}"
          prompt: "Fix: {{ steps.test.output }}"
  - id: reviews
    parallel:
      - { id: correctness, agent: explore, prompt: "Review. VERDICT: approve or reject" }
      - { id: security, agent: explore, prompt: "Review security." }
  - id: per-file
    foreach: "{{ steps.plan.output.files }}"
    as: file
    step: { prompt: "Edit {{ file }}" }
  - id: ship
    gate: { approval: "Commit?" }
`,
      "/w/fix.yaml",
    );
    expect(def.steps.map((s) => s.kind)).toEqual(["prompt", "loop", "parallel", "foreach", "gate"]);
    expect(def.budget).toEqual({ usd: 3 });
    expect(def.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => parseWorkflow("steps: [unclosed", "/w/x.yaml")).toThrow(/YAML/);
  });

  it("applies and coerces inputs", () => {
    const def = parseWorkflow(
      `name: t
inputs:
  n: { type: number, required: true }
  b: { type: boolean, default: false }
  list: { type: array }
  s: string
steps: [{ id: a, prompt: x }]`,
      "/w/t.yaml",
    );
    expect(applyInputs(def, { n: "3", b: "true", list: '["a"]', s: "x" })).toEqual({ n: 3, b: true, list: ["a"], s: "x" });
    expect(applyInputs(def, { n: 1 })).toEqual({ n: 1, b: false });
    expect(() => applyInputs(def, {})).toThrow(/inputs\.n: is required/);
    expect(() => applyInputs(def, { n: "x" })).toThrow(/must be a number/);
    expect(() => applyInputs(def, { n: 1, typo: 2 })).toThrow(/unknown input/);
  });

  it("parses all three built-ins", () => {
    expect(Object.keys(BUILTIN_WORKFLOWS).sort()).toEqual(["bugfix", "council", "plan-implement-review", "research"]);
    for (const [name, text] of Object.entries(BUILTIN_WORKFLOWS)) {
      const def = parseWorkflow(text, `builtin:${name}`);
      expect(def.name).toBe(name);
      expect(def.description).toBeTruthy();
    }
    const research = parseWorkflow(BUILTIN_WORKFLOWS.research!, "builtin:research");
    expect(research.steps.map((s) => s.kind)).toEqual(["prompt", "foreach", "prompt"]);
    const bugfix = parseWorkflow(BUILTIN_WORKFLOWS.bugfix!, "builtin:bugfix");
    expect(applyInputs(bugfix, { bug: "x" })).toEqual({ bug: "x", test: "npm test" });
  });
});

// ── the engine ──

const THREE_STEPS = `name: three
inputs:
  task: { type: string, required: true }
steps:
  - id: one
    model: alpha
    tools: [read, grep]
    prompt: "STEP1 {{ inputs.task }}"
  - id: two
    model: beta
    tools: [glob]
    prompt: "STEP2 after {{ steps.one.output }}"
  - id: three
    model: gamma
    tools: [bash, write]
    prompt: "STEP3 after {{ steps.two.output }}"
`;

describe("workflow engine", () => {
  it("runs each step with its own model and tools, stops midway and resumes without repeating finished steps", async () => {
    let hold: Promise<void> | undefined;
    let step2Arrived = deferred();
    const { log, provider, host } = setup((req) => {
      const text = userText(req);
      if (text.includes("STEP3")) return { text: "three-out" };
      if (text.includes("STEP2")) {
        step2Arrived.resolve();
        return { text: "two-out", ...(hold ? { hold } : {}) };
      }
      if (text.includes("STEP1")) return { text: "one-out" };
      return { text: "?" };
    });
    const def = parseWorkflow(THREE_STEPS, "/w/three.yaml");

    // 1. A full run: each request got the step's model and tool allowlist.
    const first = startWorkflow(def, host, { inputs: { task: "build it" } });
    const result = await first.done;
    expect(result).toMatchObject({ status: "done", output: "three-out" });
    expect(provider.calls.map((c) => c.model)).toEqual(["alpha", "beta", "gamma"]);
    expect(provider.calls.map((c) => c.tools)).toEqual([["grep", "read"], ["glob"], ["bash", "write"]]);
    expect(provider.calls[1]!.user).toContain("STEP2 after one-out");
    expect(provider.calls[2]!.user).toContain("STEP3 after two-out");
    expect(result.cost).toBeCloseTo(0.003);
    const firstEvents = log.events(first.id);
    expect(firstEvents[0]).toMatchObject({ type: "workflow.started", name: "three", source: "/w/three.yaml", digest: def.digest, inputs: { task: "build it" } });
    const finishedOne = firstEvents.find((e) => e.type === "workflow.step" && e.path === "one" && e.status === "finished");
    expect(finishedOne).toMatchObject({ output: "one-out", ok: true, model: "test/alpha" });
    expect(log.getSession(first.id)?.model).toBe("workflow:three");
    // Agent steps are child sessions of the run.
    const childId = finishedOne?.type === "workflow.step" ? finishedOne.childId : undefined;
    expect(log.getSession(childId!)?.parentId).toBe(first.id);
    expect(() => startWorkflow(def, host, { inputs: {}, resumeRunId: first.id })).toThrow(/already finished/);

    // 2. A second run, stopped while step 2 is in flight.
    provider.calls.length = 0;
    hold = new Promise(() => {});
    step2Arrived = deferred();
    const second = startWorkflow(def, host, { inputs: { task: "build it" } });
    const seen = collect(second);
    await step2Arrived.promise;
    second.abort();
    const stopped = await second.done;
    expect(stopped.status).toBe("stopped");
    expect(stopped.error).toBe("stopped");
    expect(provider.calls.map((c) => c.model)).toEqual(["alpha", "beta"]);
    expect(stepEvents(log, second.id)).toEqual(["one:started", "one:finished", "two:started", "finished:stopped"]);
    expect(seen.some((e) => e.type === "run.finished")).toBe(true);
    expect(describeRun(log, second.id)?.status).toBe("stopped");

    // 3. Resume: step 1 is reused, step 2 runs again, step 3 runs; same run session.
    provider.calls.length = 0;
    hold = undefined;
    const resumed = startWorkflow(def, host, { inputs: {}, resumeRunId: second.id });
    expect(resumed.id).toBe(second.id);
    const resumedSeen = collect(resumed);
    const done = await resumed.done;
    expect(done).toMatchObject({ status: "done", output: "three-out" });
    expect(provider.calls.some((c) => c.user.includes("STEP1"))).toBe(false);
    expect(provider.calls.map((c) => c.model)).toEqual(["beta", "gamma"]);
    expect(provider.calls.map((c) => c.tools)).toEqual([["glob"], ["bash", "write"]]);
    expect(provider.calls[0]!.user).toContain("STEP2 after one-out");
    expect(resumedSeen).toContainEqual(expect.objectContaining({ type: "step", path: "one", status: "reused" }));
    expect(resumedSeen[0]).toMatchObject({ type: "run.started", resumed: true });
    expect(stepEvents(log, second.id)).toEqual([
      "one:started",
      "one:finished",
      "two:started",
      "finished:stopped",
      "two:started",
      "two:finished",
      "three:started",
      "three:finished",
      "finished:done",
    ]);
    expect(log.events(second.id).filter((e) => e.type === "workflow.started")).toHaveLength(1);
    const summary = describeRun(log, second.id)!;
    expect(summary.status).toBe("done");
    expect(summary.steps.map((s) => `${s.path}:${s.status}`)).toEqual(["one:finished", "two:finished", "three:finished"]);
  });

  it("warns when the file changed before a resume", async () => {
    const hold = new Promise<void>(() => {});
    const arrived = deferred();
    const { host } = setup((req) => {
      if (userText(req).includes("STEP2")) {
        arrived.resolve();
        return { text: "x", hold };
      }
      return { text: "x" };
    });
    const run = startWorkflow(parseWorkflow(THREE_STEPS, "/w/three.yaml"), host, { inputs: { task: "t" } });
    await arrived.promise;
    run.abort();
    await run.done;
    const changed = parseWorkflow(`${THREE_STEPS}\n# edited\n`, "/w/three.yaml");
    host.base.provider = new RecordingProvider(() => ({ text: "y" }));
    const resumed = startWorkflow(changed, host, { inputs: {}, resumeRunId: run.id });
    const seen = collect(resumed);
    expect((await resumed.done).status).toBe("done");
    expect(seen).toContainEqual(expect.objectContaining({ type: "warning", text: expect.stringContaining("changed") }));
  });

  it("loops until a deterministic tool step passes", async () => {
    const { cwd, log, host } = setup(() => ({ text: "fixed" }));
    const def = parseWorkflow(
      `name: retry
steps:
  - id: retry
    loop:
      max: 3
      until: "{{ steps.check.ok }}"
      steps:
        - id: check
          run: { tool: bash, args: { command: "n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; echo try $n; [ $n -ge 2 ]" } }
        - id: fix
          if: "{{ !steps.check.ok }}"
          prompt: "FIX {{ steps.check.output }} at {{ loop.index }}"
`,
      join(cwd, "retry.yaml"),
    );
    const run = startWorkflow(def, host, { inputs: {} });
    const result = await run.done;
    expect(result.status).toBe("done");
    expect(result.output).toMatchObject({ check: expect.stringContaining("try 2") });
    expect(stepEvents(log, run.id)).toEqual([
      "retry:started",
      "retry[0].check:started",
      "retry[0].check:failed",
      "retry[0].fix:started",
      "retry[0].fix:finished",
      "retry[1].check:started",
      "retry[1].check:finished",
      "retry[1].fix:skipped",
      "retry:finished",
      "finished:done",
    ]);

    // A loop whose until never turns true fails after max iterations.
    const never = parseWorkflow(
      `name: never
steps:
  - id: l
    loop: { max: 2, until: "{{ steps.c.ok }}", steps: [{ id: c, run: { tool: bash, args: { command: "exit 1" } } }] }
`,
      join(cwd, "never.yaml"),
    );
    const failed = await startWorkflow(never, host, { inputs: {} }).done;
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/^l: "until" was still false after 2 iterations/);
  });

  it("runs parallel steps at once and keys their outputs by id", async () => {
    let active = 0;
    let peak = 0;
    const gate = deferred();
    const { host } = setup((req) => {
      const text = userText(req);
      active++;
      peak = Math.max(peak, active);
      if (active === 2) gate.resolve();
      const answer = text.includes("PAR-A") ? "A" : "B";
      return { text: answer, hold: gate.promise.then(() => void active--) };
    });
    const def = parseWorkflow(
      `name: par
steps:
  - id: reviews
    parallel:
      - { id: a, model: alpha, prompt: PAR-A }
      - { id: b, model: beta, prompt: PAR-B }
  - id: after
    run: { tool: bash, args: { command: "echo '{{ steps.reviews.output.a }}{{ steps.reviews.output.b }}'" } }
`,
      "/w/par.yaml",
    );
    const result = await startWorkflow(def, host, { inputs: {} }).done;
    expect(result.status).toBe("done");
    expect(peak).toBe(2);
    expect(String(result.output).trim()).toBe("AB");
  });

  it("limits agent steps to maxParallel", async () => {
    let active = 0;
    let peak = 0;
    const { host } = setup(
      () => {
        active++;
        peak = Math.max(peak, active);
        return { text: "ok", hold: new Promise<void>((r) => setTimeout(r, 20)).then(() => void active--) };
      },
      { maxParallel: 2 },
    );
    const def = parseWorkflow(`name: many\nsteps:\n  - id: p\n    foreach: [1, 2, 3, 4, 5]\n    step: { prompt: "N {{ item }}" }\n`, "/w/many.yaml");
    const result = await startWorkflow(def, host, { inputs: {} }).done;
    expect(result.status).toBe("done");
    expect(peak).toBe(2);
  });

  it("runs foreach over a list and returns outputs in item order", async () => {
    const { log, provider, host } = setup((req) => {
      const m = /ITEM (\w+)/.exec(userText(req));
      return { text: `done-${m?.[1]}` };
    });
    const def = parseWorkflow(
      `name: each
inputs:
  files: { type: array, required: true }
steps:
  - id: per-file
    foreach: "{{ inputs.files }}"
    as: file
    step:
      model: gamma
      prompt: "ITEM {{ file }}"
`,
      "/w/each.yaml",
    );
    const run = startWorkflow(def, host, { inputs: { files: '["x","y","z"]' } });
    const result = await run.done;
    expect(result).toMatchObject({ status: "done", output: ["done-x", "done-y", "done-z"] });
    expect(provider.calls.every((c) => c.model === "gamma")).toBe(true);
    expect(stepEvents(log, run.id).filter((s) => s.endsWith(":finished")).sort()).toEqual(["per-file:finished", "per-file[0]:finished", "per-file[1]:finished", "per-file[2]:finished"]);

    const notList = parseWorkflow(`name: bad\nsteps:\n  - id: f\n    foreach: "{{ inputs.x }}"\n    step: { prompt: x }\n`, "/w/bad.yaml");
    const failed = await startWorkflow(notList, host, { inputs: {} }).done;
    expect(failed.error).toMatch(/foreach needs a list/);
  });

  it("skips steps whose if is false", async () => {
    const { log, provider, host } = setup(() => ({ text: "ran" }));
    const def = parseWorkflow(
      `name: maybe
inputs:
  flag: { type: boolean, default: false }
steps:
  - id: maybe
    if: "{{ inputs.flag }}"
    prompt: MAYBE
  - id: report
    run: { tool: bash, args: { command: "echo ok={{ steps.maybe.ok }} out={{ steps.maybe.output }}" } }
`,
      "/w/maybe.yaml",
    );
    const run = startWorkflow(def, host, { inputs: { flag: "false" } });
    const result = await run.done;
    expect(result.status).toBe("done");
    expect(String(result.output).trim()).toBe("ok=false out=");
    expect(provider.calls).toHaveLength(0);
    expect(stepEvents(log, run.id)).toContain("maybe:skipped");
  });

  describe("typed outputs", () => {
    const def = parseWorkflow(
      `name: typed
steps:
  - id: plan
    agent: explore
    prompt: PLAN
    output:
      type: object
      properties:
        files: { type: array, items: { type: string }, maxItems: 2 }
      required: [files]
`,
      "/w/typed.yaml",
    );

    it("parses the last json block", async () => {
      const { provider, host } = setup(() => ({ text: 'Sure.\n```json\n{"files": ["old.ts"]}\n```\nand finally\n```json\n{"files": ["a.ts", "b.ts"]}\n```' }));
      const result = await startWorkflow(def, host, { inputs: {} }).done;
      expect(result).toMatchObject({ status: "done", output: { files: ["a.ts", "b.ts"] } });
      expect(provider.calls[0]!.user).toContain("End your reply with a JSON object matching this schema");
    });

    it("asks once more in the same child session, quoting the problem", async () => {
      const { provider, host } = setup((req) => (userText(req).includes("did not end with valid JSON") ? { text: 'Fixed: {"files": ["a.ts"]}' } : { text: '{"files": "a.ts"}' }));
      const result = await startWorkflow(def, host, { inputs: {} }).done;
      expect(result).toMatchObject({ status: "done", output: { files: ["a.ts"] } });
      expect(provider.calls).toHaveLength(2);
      expect(provider.calls[0]!.sessionId).toBe(provider.calls[1]!.sessionId);
      expect(provider.calls[1]!.user).toContain("files must be an array");
    });

    it("fails the step when the retry is still invalid", async () => {
      const { log, provider, host } = setup(() => ({ text: '{"files": ["a", "b", "c"]}' }));
      const run = startWorkflow(def, host, { inputs: {} });
      const result = await run.done;
      expect(result.status).toBe("failed");
      expect(result.error).toMatch(/^plan: the reply did not match the output schema: .*at most 2/);
      expect(provider.calls).toHaveLength(2);
      expect(stepEvents(log, run.id)).toEqual(["plan:started", "plan:failed", "finished:failed"]);
    });
  });

  it("asks approval gates through respond", async () => {
    const def = parseWorkflow(`name: g\ninputs: { what: string }\nsteps:\n  - id: ship\n    gate: { approval: "Ship {{ inputs.what }}?" }\n`, "/w/g.yaml");
    for (const [decision, status] of [["allow-once", "done"], ["deny", "failed"]] as const) {
      const { host } = setup(() => ({ text: "" }));
      const run = startWorkflow(def, host, { inputs: { what: "v1" } });
      run.subscribe((e) => {
        if (e.type === "permission.requested") {
          expect(e.request).toMatchObject({ tool: GATE_TOOL, title: "Ship v1?" });
          expect(run.pendingApprovals()).toHaveLength(1);
          run.respond(e.request.callId, { decision });
        }
      });
      const result = await run.done;
      expect(result.status).toBe(status);
      expect(run.pendingApprovals()).toHaveLength(0);
    }
  });

  it("does one of the user's routines, asked about at the start and at its risky steps (Phase 15 §7)", async () => {
    const def = parseWorkflow(`name: r\ninputs: { who: string }\nsteps:\n  - id: tell\n    routine: weekly\n    with: { to: "{{ inputs.who }}" }\n`, "/w/r.yaml");
    expect(() => parseWorkflow("name: r\nsteps:\n  - id: a\n    routine: ../x\n", "/w/r.yaml")).toThrow(/routine/);
    for (const deny of [undefined, "Do your", "weekly:"]) {
      const did: string[] = [];
      const { host } = setup(() => ({ text: "x" }), {
        live: {
          async routine({ name, values, ask }) {
            did.push(`${name} ${JSON.stringify(values)}`);
            return (await ask("Mail: Send")) ? { ok: true, text: "all 2 steps done" } : { ok: false, text: "The user said no." };
          },
        },
      });
      const run = startWorkflow(def, host, { inputs: { who: "Mia" } });
      const asked: string[] = [];
      run.subscribe((e) => {
        if (e.type !== "permission.requested") return;
        asked.push(e.request.title);
        run.respond(e.request.callId, { decision: deny && e.request.title.startsWith(deny) ? "deny" : "allow-once" });
      });
      const result = await run.done;
      expect(result.status).toBe(deny ? "failed" : "done");
      expect(asked).toEqual(["Do your routine weekly on the screen (to: Mia)?", ...(deny === "Do your" ? [] : ["weekly: Mail: Send"])]);
      expect(did).toEqual(deny === "Do your" ? [] : ['weekly {"to":"Mia"}']);
    }
    const none = setup(() => ({ text: "x" }));
    expect(await startWorkflow(def, none.host, { inputs: { who: "Mia" } }).done).toMatchObject({ status: "failed", error: expect.stringMatching(/routines are not available here/) });
  });

  it("gives a live: step the screen only after the user agrees, and takes it back after (Phase 8 §14.5)", async () => {
    const def = parseWorkflow(`name: l\nsteps:\n  - id: fill\n    prompt: Fill the form.\n    live: { apps: [firefox, files] }\n`, "/w/l.yaml");
    expect(def.kind === "yaml" && def.steps[0]).toMatchObject({ kind: "prompt", live: { apps: ["firefox", "files"] } });
    expect(() => parseWorkflow(`name: l\nsteps:\n  - id: fill\n    prompt: x\n    live: { app: firefox }\n`, "/w/l.yaml")).toThrow(/live.*app|apps/);
    for (const decision of ["allow-once", "deny"] as const) {
      const calls: string[] = [];
      const { host } = setup(() => ({ text: "filled" }), {
        live: {
          async start(apps, session) {
            calls.push(`start ${JSON.stringify(apps)} ${session.busy ? "busy" : "idle"}`);
            return async () => void calls.push("stop");
          },
        },
      });
      const run = startWorkflow(def, host, { inputs: {} });
      run.subscribe((e) => {
        if (e.type === "permission.requested") {
          expect(e.request).toMatchObject({ tool: GATE_TOOL, title: "Let step fill see and use firefox, files on the screen?", gate: "live control" });
          run.respond(e.request.callId, { decision });
        }
      });
      const result = await run.done;
      if (decision === "deny") {
        expect(result).toMatchObject({ status: "failed", error: "fill: live control not allowed" });
        expect(calls).toEqual([]);
      } else {
        expect(result.status).toBe("done");
        expect(calls).toEqual(['start ["firefox","files"] idle', "stop"]);
      }
    }
    const none = setup(() => ({ text: "x" }));
    expect(await startWorkflow(def, none.host, { inputs: {} }).done).toMatchObject({ status: "failed", error: expect.stringMatching(/live control is not available here/) });
  });

  it("asks before a tool step the mode does not allow", async () => {
    const { cwd, host } = setup(() => ({ text: "" }), { mode: "ask" });
    const def = parseWorkflow(`name: t\nsteps:\n  - id: w\n    run: { tool: write, args: { path: out.txt, content: hi } }\n`, join(cwd, "t.yaml"));
    const run = startWorkflow(def, host, { inputs: {} });
    const asked: string[] = [];
    run.subscribe((e) => {
      if (e.type === "permission.requested") {
        asked.push(e.request.title);
        run.respond(e.request.callId, { decision: "allow-once" });
      }
    });
    expect((await run.done).status).toBe("done");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("[w]");
  });

  it("passes a review gate only on VERDICT: approve", async () => {
    const def = parseWorkflow(`name: r\nsteps:\n  - id: review\n    gate: { review: { prompt: REVIEW, model: beta } }\n`, "/w/r.yaml");
    const approve = setup(() => ({ text: "Looks fine.\nverdict: Approve" }));
    expect(await startWorkflow(def, approve.host, { inputs: {} }).done).toMatchObject({ status: "done" });
    expect(approve.provider.calls[0]!.model).toBe("beta");
    const reject = setup(() => ({ text: "End with VERDICT: approve or VERDICT: reject.\nVERDICT: reject" }));
    const result = await startWorkflow(def, reject.host, { inputs: {} }).done;
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/VERDICT: reject/);
  });

  it("stops the run when its budget is used up, and resumes with a new budget", async () => {
    const { provider, host } = setup(() => ({ text: "out", cost: 0.001 }));
    const def = parseWorkflow(`budget: { usd: 0.0015 }\n${THREE_STEPS}`, "/w/three.yaml");
    const run = startWorkflow(def, host, { inputs: { task: "t" } });
    const result = await run.done;
    expect(result).toMatchObject({ status: "stopped", error: "budget" });
    expect(provider.calls.map((c) => c.model)).toEqual(["alpha", "beta"]);
    provider.calls.length = 0;
    const resumed = await startWorkflow(def, host, { inputs: {}, resumeRunId: run.id, budget: { usd: 1 } }).done;
    expect(resumed.status).toBe("done");
    expect(provider.calls.map((c) => c.model)).toEqual(["beta", "gamma"]);
  });

  it("runs custom agents with their prompt, tools and model", async () => {
    const reviewer: AgentDefinition = {
      name: "reviewer",
      description: "Reviews code.",
      prompt: "You are REVIEWER-PROMPT.",
      tools: ["read", "task"],
      model: "beta",
      mode: "plan",
      source: { scope: "project", origin: "fry", file: "/x/reviewer.md" },
    };
    const { provider, host } = setup(() => ({ text: "reviewed" }), { agents: [reviewer] });
    const def = parseWorkflow(`name: c\nsteps:\n  - id: r\n    agent: reviewer\n    prompt: CHECK\n  - id: unknown\n    agent: nobody\n    prompt: x\n`, "/w/c.yaml");
    const result = await startWorkflow(def, host, { inputs: {} }).done;
    expect(provider.calls[0]).toMatchObject({ model: "beta", tools: ["read"] });
    expect(provider.calls[0]!.system).toContain("# Agent instructions\n\nYou are REVIEWER-PROMPT.");
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/no agent called "nobody"/);
  });

  it("removes task unless a step lists it, and rejects unknown models and tools", async () => {
    const { provider, host } = setup(() => ({ text: "x" }));
    const def = parseWorkflow(`name: t\nsteps:\n  - id: all\n    prompt: ALL\n  - id: bad\n    model: nope\n    prompt: x\n    continue-on-error: true\n  - id: badtool\n    tools: [hammer]\n    prompt: x\n`, "/w/t.yaml");
    const result = await startWorkflow(def, host, { inputs: {} }).done;
    expect(provider.calls[0]!.tools).not.toContain("task");
    expect(provider.calls[0]!.tools).toContain("bash");
    expect(result.error).toMatch(/^badtool: unknown tool hammer/);
  });

  it("runs a nested workflow file relative to its parent", async () => {
    const { cwd, log, host } = setup(() => ({ text: "" }));
    mkdirSync(join(cwd, "flows"));
    writeFileSync(join(cwd, "flows", "child.yaml"), `name: child\ninputs: { word: { type: string, required: true } }\nsteps:\n  - id: say\n    run: { tool: bash, args: { command: "echo hi-{{ inputs.word }}" } }\noutput: "{{ steps.say.output }}"\n`);
    writeFileSync(join(cwd, "flows", "parent.yaml"), `name: parent\ninputs: { w: string }\nsteps:\n  - id: sub\n    workflow: child.yaml\n    inputs: { word: "{{ inputs.w }}" }\n`);
    const def = await loadWorkflow("flows/parent.yaml", { cwd, configDir: "", trusted: false });
    const run = startWorkflow(def, host, { inputs: { w: "there" } });
    const result = await run.done;
    expect(result.status).toBe("done");
    expect(String(result.output).trim()).toBe("hi-there");
    expect(stepEvents(log, run.id)).toEqual(["sub:started", "sub.say:started", "sub.say:finished", "sub:finished", "finished:done"]);
  });

  it("runs script workflows with step ids as resume keys", async () => {
    const { cwd, log, provider, host } = setup((req) => {
      const text = userText(req);
      if (text.includes("SCRIPT-PLAN")) return { text: '```json\n{"files": ["a", "b"]}\n```' };
      const m = /EDIT (\w+)/.exec(text);
      return { text: `edited ${m?.[1]}` };
    });
    const file = join(cwd, "flow.mjs");
    writeFileSync(
      file,
      `export const description = "a test script";
export default async function (wf) {
  const plan = await wf.agent("plan", { prompt: "SCRIPT-PLAN " + wf.inputs.task, model: "beta", output: { type: "object", properties: { files: { type: "array" } }, required: ["files"] } });
  const edits = await wf.parallel(plan.files.map((f) => () => wf.agent("edit:" + f, { prompt: "EDIT " + f, model: "gamma" })));
  const test = await wf.tool("test", "bash", { command: "echo tested" });
  if (globalThis.__fryWorkflowFail) throw new Error("boom after the steps");
  const gate = await wf.gate("check", { run: "true" });
  return { edits, ok: test.ok, gate };
}
`,
    );
    const script = await loadScriptWorkflow(file);
    expect(script).toMatchObject({ kind: "script", name: "flow", description: "a test script" });
    const g = globalThis as { __fryWorkflowFail?: boolean };
    g.__fryWorkflowFail = true;
    try {
      const first = startWorkflow(script, host, { inputs: { task: "do" } });
      const failed = await first.done;
      expect(failed).toMatchObject({ status: "failed", error: "boom after the steps" });
      expect(provider.calls.map((c) => c.model).sort()).toEqual(["beta", "gamma", "gamma"]);
      expect(stepEvents(log, first.id).filter((s) => s.endsWith(":finished")).sort()).toEqual(["edit:a:finished", "edit:b:finished", "plan:finished", "test:finished"]);

      g.__fryWorkflowFail = false;
      provider.calls.length = 0;
      const resumed = await startWorkflow(script, host, { inputs: {}, resumeRunId: first.id }).done;
      expect(resumed).toMatchObject({ status: "done", output: { edits: ["edited a", "edited b"], ok: true, gate: true } });
      expect(provider.calls).toHaveLength(0);
      expect(stepEvents(log, first.id).slice(-3)).toEqual(["check:started", "check:finished", "finished:done"]);
    } finally {
      delete g.__fryWorkflowFail;
    }
  });

  it("finds workflows nearest first, gating project scripts on trust", async () => {
    const root = tempDir();
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, ".fry", "workflows"), { recursive: true });
    mkdirSync(join(root, "sub", ".fry", "workflows"), { recursive: true });
    const config = join(root, "config");
    mkdirSync(join(config, "workflows"), { recursive: true });
    writeFileSync(join(root, ".fry", "workflows", "deploy.yaml"), "name: deploy\ndescription: outer\nsteps: [{ id: a, prompt: x }]\n");
    writeFileSync(join(root, "sub", ".fry", "workflows", "deploy.yml"), "name: deploy\ndescription: inner\nsteps: [{ id: a, prompt: x }]\n");
    writeFileSync(join(root, "sub", ".fry", "workflows", "broken.yaml"), "name: broken\nsteps: []\n");
    writeFileSync(join(root, ".fry", "workflows", "script.mjs"), 'export const description = "scripted";\nexport default async () => 1;\n');
    writeFileSync(join(config, "workflows", "research.yaml"), "name: research\ndescription: mine\nsteps: [{ id: a, prompt: x }]\n");
    const cwd = join(root, "sub");

    const untrusted = findWorkflows({ cwd, configDir: config, trusted: false });
    const byName = Object.fromEntries(untrusted.workflows.map((w) => [w.name, w]));
    expect(byName.deploy).toMatchObject({ description: "inner", kind: "yaml", scope: "project" });
    expect(byName.research).toMatchObject({ description: "mine", scope: "user" });
    expect(byName.bugfix).toMatchObject({ kind: "builtin", source: "builtin:bugfix" });
    expect(byName.script).toBeUndefined();
    expect(untrusted.skipped.map((s) => s.reason).join("\n")).toMatch(/trusted folder/);
    expect(untrusted.skipped.some((s) => s.source.endsWith("broken.yaml"))).toBe(true);
    expect(untrusted.skipped.some((s) => s.source.endsWith("deploy.yaml") && /already taken/.test(s.reason))).toBe(true);

    const trusted = findWorkflows({ cwd, configDir: config, trusted: true });
    expect(trusted.workflows.find((w) => w.name === "script")).toMatchObject({ kind: "script", description: "scripted" });

    expect(await loadWorkflow("deploy", { cwd, configDir: config, trusted: false })).toMatchObject({ kind: "yaml", description: "inner" });
    expect(await loadWorkflow("builtin:research", { cwd, configDir: config, trusted: false })).toMatchObject({ name: "research", source: "builtin:research" });
    await expect(loadWorkflow("script", { cwd, configDir: config, trusted: false })).rejects.toThrow(/trusted folder/);
    expect(await loadWorkflow("script", { cwd, configDir: config, trusted: true })).toMatchObject({ kind: "script" });
  });
});

// ── Phase 4: external agents, fallback chains, roles, shorthands, worktrees, goal ──

/** A fake agent backend host: each agent answers with its function's text, and may write files in its folder. */
function fakeAgents(behaviours: Record<string, (cwd: string, prompt: string) => string | Promise<string>>) {
  const prompts: { agent: string; cwd: string; text: string }[] = [];
  const specs: AgentSpec[] = Object.keys(behaviours).map((id) => ({ id, name: `Fake ${id}`, command: "fake-agent", args: [], source: "config", status: "ready" }));
  const host: AgentBackendHost = {
    list: () => specs,
    get: (id) => specs.find((s) => s.id === id),
    async open(o) {
      let n = 0;
      return {
        agentId: o.agentId,
        agentSessionId: `fake-${o.agentId}-${++n}`,
        async prompt(content) {
          const text = content.map((c) => c.text).join("\n");
          prompts.push({ agent: o.agentId, cwd: o.cwd, text });
          const reply = await behaviours[o.agentId]!(o.cwd, text);
          o.callbacks.update({ type: "text", delta: reply });
          return { stopReason: "end_turn" as const };
        },
        async close() {},
      };
    },
  };
  return { host, prompts };
}

function gitRepo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fry-wfrepo-")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test User");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(root, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return root;
}

describe("phase 4 workflow schema", () => {
  it("parses model chains, worktree steps and external agents, rejecting tools and model for acp: agents", () => {
    const def = parseWorkflow(
      `name: p4
steps:
  - id: a
    model: [alpha, beta]
    worktree: true
    prompt: x
  - id: b
    agent: acp:claude
    prompt: y
`,
      "/w/p4.yaml",
    );
    expect(def.steps[0]).toMatchObject({ kind: "prompt", model: ["alpha", "beta"], worktree: true });
    expect(def.steps[1]).toMatchObject({ kind: "prompt", agent: "acp:claude" });
    let error: WorkflowError | undefined;
    try {
      parseWorkflow(
        `name: bad
steps:
  - { id: a, agent: "acp:claude", tools: [read], prompt: x }
  - { id: b, agent: "acp:claude", model: alpha, prompt: x }
  - { id: c, model: [], prompt: x }
  - { id: d, worktree: yes-please, prompt: x }
  - { id: e, council: { models: [alpha], prompt: x } }
  - { id: f, gate: { review: { prompt: x, worktree: true } } }
`,
        "/w/bad.yaml",
      );
    } catch (e) {
      error = e as WorkflowError;
    }
    const text = error!.problems.join("\n");
    expect(text).toMatch(/steps\[0\]\.tools: does not apply to the external agent "acp:claude"/);
    expect(text).toMatch(/steps\[1\]\.model: does not apply to the external agent/);
    expect(text).toMatch(/steps\[2\]\.model: must be a model name or a list/);
    expect(text).toMatch(/steps\[3\]\.worktree: must be true or false/);
    expect(text).toMatch(/steps\[4\]\.council\.models: must be a list of at least two/);
    expect(text).toMatch(/steps\[5\]\.gate\.review: unknown field "worktree"/);
  });

  it("expands council, arena, architect and second_opinion into existing step kinds", () => {
    const def = parseWorkflow(
      `name: shorthands
steps:
  - id: ask
    council: { models: [alpha, role:planner], prompt: "Q {{ inputs.q }}", synthesise: gamma }
  - id: race
    arena: { models: [alpha, beta], prompt: P, judge: gamma }
  - id: build
    architect: { planner: alpha, editor: beta, prompt: B }
  - id: checked
    model: beta
    prompt: C
    second_opinion: { model: gamma }
`,
      "/w/s.yaml",
    );
    const [ask, race, build, checked] = def.steps as LoopStep[];
    expect(ask).toMatchObject({ kind: "loop", max: 1, result: "{{ steps.synthesis.output }}" });
    const members = (ask!.steps[0] as ParallelStep).steps as PromptStep[];
    expect(members.map((m) => [m.id, m.model, m.agent])).toEqual([
      ["alpha", "alpha", "explore"],
      ["role-planner", "role:planner", "explore"],
    ]);
    expect(ask!.steps[1]).toMatchObject({ id: "synthesis", model: "gamma" });
    expect(race!.steps.map((s) => s.id)).toEqual(["answers", "judge"]);
    expect(race!.result).toEqual({ answers: "{{ steps.answers.output }}", ranking: "{{ steps.judge.output }}" });
    expect(build!.steps.map((s) => [s.id, (s as PromptStep).model, (s as PromptStep).agent])).toEqual([
      ["plan", "alpha", "explore"],
      ["edit", "beta", undefined],
    ]);
    expect(checked!.steps.map((s) => s.kind)).toEqual(["prompt", "gate"]);
    expect(checked!.steps[1]).toMatchObject({ gate: { type: "review", model: "gamma" } });
  });
});

describe("phase 4 workflow engine", () => {
  it("runs a council: each model answers, then the synthesiser sees every answer", async () => {
    const { host, provider, log } = setup((req) => {
      if (req.model.id === "gamma") return { text: `SYNTH(${userText(req).includes("ANSWER-alpha") && userText(req).includes("ANSWER-beta")})` };
      return { text: `ANSWER-${req.model.id}` };
    });
    const def = parseWorkflow(`name: c\nsteps:\n  - id: ask\n    council: { models: [alpha, beta], prompt: "Which?", synthesise: gamma }\n`, "/w/c.yaml");
    const run = startWorkflow(def, host, { inputs: {} });
    const result = await run.done;
    expect(result).toMatchObject({ status: "done", output: "SYNTH(true)" });
    expect(provider.calls.map((c) => c.model).sort()).toEqual(["alpha", "beta", "gamma"]);
    expect(stepEvents(log, run.id)).toContain("ask[0].answers.alpha:finished");
  });

  it("moves a step to the next model in its chain when the first fails before output", async () => {
    const { host, log } = setup((req) => (req.model.id === "alpha" ? { fail: "529 overloaded" } : { text: `from ${req.model.id}` }));
    const def = parseWorkflow(`name: f\nsteps:\n  - id: s\n    model: [alpha, beta]\n    prompt: hi\n`, "/w/f.yaml");
    const run = startWorkflow(def, host, { inputs: {} });
    const result = await run.done;
    expect(result).toMatchObject({ status: "done", output: "from beta" });
    const step = log.events(run.id).findLast((e) => e.type === "workflow.step" && e.path === "s");
    expect(step).toMatchObject({ status: "finished", model: "test/beta" });
    const childId = step?.type === "workflow.step" ? step.childId! : "";
    expect(log.events(childId).some((e) => e.type === "model.fallback" && e.from === "test/alpha" && e.to === "test/beta")).toBe(true);
  });

  it("resolves role: models through the host, falling back to the default model for an unset role", async () => {
    const { host, provider } = setup(() => ({ text: "ok" }));
    host.resolveModel = createModelResolver({ provider, roles: { planner: "beta" } });
    const def = parseWorkflow(`name: r\nsteps:\n  - { id: a, model: "role:planner", prompt: A }\n  - { id: b, model: "role:reviewer", prompt: B }\n  - { id: c, model: ["role:reviewer", gamma], prompt: C }\n`, "/w/r.yaml");
    await startWorkflow(def, host, { inputs: {} }).done;
    expect(provider.calls.map((c) => c.model)).toEqual(["beta", "alpha", "gamma"]);
  });

  it("renders model templates, as the built-in council does", async () => {
    const { host, provider } = setup((req) => ({ text: req.model.id === "gamma" ? "combined" : `answer from ${req.model.id}` }));
    const def = parseWorkflow(BUILTIN_WORKFLOWS.council!, "builtin:council");
    const result = await startWorkflow(def, host, { inputs: { question: "Why?", models: ["alpha", "beta"], synthesise: "gamma" } }).done;
    expect(result).toMatchObject({ status: "done", output: "combined" });
    expect(provider.calls.map((c) => c.model)).toEqual(expect.arrayContaining(["alpha", "beta", "gamma"]));
    expect(provider.calls.find((c) => c.model === "gamma")!.user).toContain("answer from alpha");
  });

  it("runs steps on external agents named acp:<id> or by a known id, and rejects tools for them", async () => {
    const { host: agents, prompts } = fakeAgents({ claude: () => "claude says hi", opencode: () => '```json\n{"n": 2}\n```' });
    const { host, provider, log } = setup(() => ({ text: "fry step" }));
    host.agentBackends = agents;
    const def = parseWorkflow(
      `name: ext
steps:
  - { id: a, agent: "acp:claude", prompt: "first" }
  - { id: b, agent: opencode, prompt: "second {{ steps.a.output }}", output: { type: object, properties: { n: { type: number } }, required: [n] } }
  - { id: c, model: beta, prompt: "fry after {{ steps.b.output.n }}" }
`,
      "/w/ext.yaml",
    );
    const run = startWorkflow(def, host, { inputs: {} });
    const result = await run.done;
    expect(result).toMatchObject({ status: "done", output: "fry step" });
    expect(prompts.map((p) => p.agent)).toEqual(["claude", "opencode"]);
    expect(prompts[1]!.text).toContain("second claude says hi");
    expect(prompts[1]!.text).toContain("End your reply with a JSON object");
    expect(provider.calls.map((c) => c.user).join()).toContain("fry after 2");
    const steps = log.events(run.id).filter((e) => e.type === "workflow.step" && e.status === "finished");
    expect(steps.map((e) => (e.type === "workflow.step" ? e.model : ""))).toEqual(["agent/claude", "agent/opencode", "test/beta"]);

    const bad = parseWorkflow(`name: bad\nsteps:\n  - { id: a, agent: opencode, tools: [read], prompt: x }\n`, "/w/bad.yaml");
    const failed = await startWorkflow(bad, host, { inputs: {} }).done;
    expect(failed.error).toMatch(/tools: does not apply to the external agent "opencode"/);
    const missing = parseWorkflow(`name: m\nsteps:\n  - { id: a, agent: "acp:nobody", prompt: x }\n`, "/w/m.yaml");
    expect((await startWorkflow(missing, host, { inputs: {} }).done).error).toMatch(/no external agent "nobody" \(known: claude, opencode\)/);
  });

  it("runs a worktree step in its own branch and reports branch and diff", async () => {
    const repo = gitRepo();
    const { host } = setup((req) => (hasToolResult(req) ? { text: "wrote it" } : { calls: [{ name: "write", args: { path: "new.txt", content: "hi\n" } }] }));
    host.cwd = repo;
    host.dataDir = join(repo, "..", "data");
    const def = parseWorkflow(`name: wt\nsteps:\n  - { id: edit, worktree: true, prompt: "add a file" }\n`, "/w/wt.yaml");
    const run = startWorkflow(def, host, { inputs: {} });
    const result = await run.done;
    expect(result.status).toBe("done");
    const out = result.output as { text: string; branch: string; diff: string };
    expect(out.text).toBe("wrote it");
    expect(out.branch).toMatch(/^fry\/.+\/edit$/);
    expect(out.diff).toMatch(/new\.txt/);
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    expect(execFileSync("git", ["show", `${out.branch}:new.txt`], { cwd: repo, encoding: "utf8" })).toBe("hi\n");
    expect(execFileSync("git", ["log", "-1", "--format=%s", out.branch], { cwd: repo, encoding: "utf8" }).trim()).toBe("fry: wt edit");
    const kinds = host.log.events(run.id).map((e) => e.type);
    expect(kinds).toContain("worktree.created");
    expect(kinds).toContain("worktree.removed");
  });

  it("offers the built-in oracle and librarian agents, oracle on role:oracle then role:planner", async () => {
    const { host, provider } = setup(() => ({ text: "ok" }));
    const def = parseWorkflow(`name: b\nsteps:\n  - { id: o, agent: oracle, prompt: ORACLE-Q }\n  - { id: l, agent: librarian, prompt: LIBRARIAN-Q }\n`, "/w/b.yaml");
    host.resolveModel = createModelResolver({ provider, roles: { planner: "beta" } });
    await startWorkflow(def, host, { inputs: {} }).done;
    host.resolveModel = createModelResolver({ provider, roles: { oracle: "gamma", planner: "beta" } });
    await startWorkflow(def, host, { inputs: {} }).done;
    host.resolveModel = createModelResolver({ provider });
    await startWorkflow(def, host, { inputs: {} }).done;
    const oracle = provider.calls.filter((c) => c.user.includes("ORACLE-Q"));
    expect(oracle.map((c) => c.model)).toEqual(["beta", "gamma", "alpha"]);
    expect(oracle[0]!.system).toContain("direct recommendation");
    const librarian = provider.calls.find((c) => c.user.includes("LIBRARIAN-Q"))!;
    expect(librarian.tools.sort()).toEqual(["glob", "grep", "read", "web_fetch"]);
    // A custom agent of the same name replaces the built-in.
    const mine: AgentDefinition = { name: "oracle", description: "mine", prompt: "MY ORACLE", source: { scope: "project", origin: "fry", file: "/x.md" } };
    host.agents = [mine];
    await startWorkflow(def, host, { inputs: {} }).done;
    expect(provider.calls.findLast((c) => c.user.includes("ORACLE-Q"))!.system).toContain("MY ORACLE");
  });

  it("lists council, manager and goal as built-ins", async () => {
    const cwd = tempDir();
    const names = findWorkflows({ cwd, configDir: "", trusted: false }).workflows.filter((w) => w.kind === "builtin").map((w) => w.name);
    expect(names).toEqual(expect.arrayContaining(["council", "manager", "goal"]));
    expect(await loadWorkflow("manager", { cwd, configDir: "", trusted: false })).toMatchObject({ kind: "script", source: "builtin:manager" });
    expect(await loadWorkflow("builtin:goal", { cwd, configDir: "", trusted: false })).toMatchObject({ kind: "script", name: "goal" });
  });

  it("goal mode works in rounds until the check passes", async () => {
    let round = 0;
    const { host, cwd } = setup((req) => {
      if (hasToolResult(req)) return { text: `round done` };
      round++;
      return round === 2 ? { calls: [{ name: "write", args: { path: "done.txt", content: "yes\n" } }] } : { text: "still working" };
    });
    const def = await loadWorkflow("goal", { cwd, configDir: "", trusted: false });
    const run = startWorkflow(def, host, { inputs: { goal: "make done.txt exist", check: "test -f done.txt", max: 4 } });
    const result = await run.done;
    expect(result).toMatchObject({ status: "done", output: { met: true, rounds: 2, by: "check" } });
    expect(readFileSync(join(cwd, "done.txt"), "utf8")).toBe("yes\n");
    expect(stepEvents(host.log, run.id)).toEqual(["round-1:started", "round-1:finished", "check-1:started", "check-1:failed", "round-2:started", "round-2:finished", "check-2:started", "check-2:finished", "finished:done"]);
    const second = host.log.events(host.log.events(run.id).flatMap((e) => (e.type === "workflow.step" && e.path === "round-2" && e.childId ? [e.childId] : []))[0]!);
    expect(second.some((e) => e.type === "user.message" && e.text.includes("The check `test -f done.txt` failed"))).toBe(true);

    const never = startWorkflow(def, host, { inputs: { goal: "impossible", check: "false", max: 2 } });
    expect(await never.done).toMatchObject({ status: "failed", error: expect.stringMatching(/not met after 2 rounds/) });
  });
});
