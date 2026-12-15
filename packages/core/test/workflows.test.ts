import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type AgentDefinition,
  builtinTools,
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
    has(/^steps\[2\]\.loop\.steps\[0\]: needs exactly one of prompt, run, parallel, foreach, loop, gate, workflow \(found prompt, run\)/);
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
    expect(Object.keys(BUILTIN_WORKFLOWS).sort()).toEqual(["bugfix", "plan-implement-review", "research"]);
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
