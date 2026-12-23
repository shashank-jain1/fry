import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { parseDocument } from "yaml";
import type { PermissionMode } from "../permissions.js";
import { checkDeep, checkTemplate } from "./expr.js";

/**
 * Workflow definitions (docs/phases/phase-3-extensibility.md §8.1–8.2): the types, and a
 * parser that reports every problem in a file at once, each with its YAML path.
 */

export const STEP_KINDS = ["prompt", "run", "parallel", "foreach", "loop", "gate", "workflow", "routine"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
/** Multi-model shorthands (Phase 4 §8.2), expanded by the parser into the kinds above. */
export const SHORTHAND_KINDS = ["council", "arena", "architect"] as const;

export const MAX_LOOP = 50;
const ID = /^[a-zA-Z0-9_-]+$/;
const MODES: PermissionMode[] = ["plan", "ask", "auto-edit", "auto", "full"];
const RESERVED_NAMES = new Set(["inputs", "steps", "loop"]);

/** Fields shared by every step. */
export interface StepBase {
  id: string;
  /** A condition: `{{ expr }}`, a bare expression, or a boolean. The step is skipped when false. */
  if?: string | boolean;
  continueOnError?: boolean;
}

/** How an agent runs: used by prompt steps and review gates. */
export interface AgentFields {
  /**
   * "explore", "general" (the default), a custom agent's name, or an external agent:
   * `acp:<id>`, or an id the host's agent backends know that is not a Fry agent (Phase 4 §8.1).
   */
  agent?: string;
  /** Model reference, resolved by the host; a list is a fallback chain for this step (Phase 4 §8.3). */
  model?: string | string[];
  /** Tool allowlist. `task` is removed unless listed here. */
  tools?: string[];
  mode?: PermissionMode;
  budget?: { usd: number };
  /** JSON schema of a typed output (§8.4). */
  output?: Record<string, unknown>;
}

export interface PromptStep extends StepBase, AgentFields {
  kind: "prompt";
  prompt: string;
  /** Run in a fresh git worktree; the output gains `branch` and `diff` (Phase 4 §8.1). */
  worktree?: boolean;
  /** Script workflows only: the child session's working directory (manager mode's worktrees). */
  cwd?: string;
  /** Fry Live (Phase 8 §14.5): the step's session may see and use these apps. Asked first. */
  live?: { apps: string[] | "all" };
}

/** True for `acp:<id>` agent names, which always mean an external agent. */
export function isAcpAgentName(name: string | undefined): name is string {
  return typeof name === "string" && name.startsWith("acp:") && name.length > 4;
}

export interface ToolCallSpec {
  tool: string;
  args: Record<string, unknown>;
}

/** One of the user's routines, done on the screen without a model (Phase 15 §7). */
export interface RoutineStepDef extends StepBase {
  kind: "routine";
  routine: string;
  values: Record<string, unknown>;
}

export interface RunStep extends StepBase, ToolCallSpec {
  kind: "run";
  /** Script workflows only: the folder the tool runs in (permission checks use it as the root). */
  cwd?: string;
  /** Script workflows only (`wf.step`): run this instead of a tool; its result is the output. */
  fn?: () => Promise<unknown>;
}

export interface ParallelStep extends StepBase {
  kind: "parallel";
  steps: StepDef[];
}

export interface ForeachStep extends StepBase {
  kind: "foreach";
  /** A template that must give a list, or a literal list. */
  items: string | unknown[];
  /** The name each item has in expressions; "item" by default. */
  as: string;
  step: StepDef;
  /** Run the items one after another instead of at once. */
  sequential?: boolean;
}

export interface LoopStep extends StepBase {
  kind: "loop";
  max: number;
  until?: string | boolean;
  steps: StepDef[];
  /** Set by shorthand expansion: a template rendered in the last iteration's scope as the output. */
  result?: unknown;
}

export type GateSpec =
  | { type: "approval"; text: string }
  | ({ type: "run" } & ToolCallSpec)
  | ({ type: "review"; prompt: string } & AgentFields);

export interface GateStep extends StepBase {
  kind: "gate";
  gate: GateSpec;
}

export interface WorkflowStep extends StepBase {
  kind: "workflow";
  /** A file path relative to the parent workflow's file, or a built-in's name. */
  file: string;
  inputs: Record<string, unknown>;
}

export type StepDef = PromptStep | RunStep | ParallelStep | ForeachStep | LoopStep | GateStep | WorkflowStep | RoutineStepDef;

export type InputType = "string" | "number" | "boolean" | "array" | "object";

export interface InputDef {
  type?: InputType;
  required?: boolean;
  default?: unknown;
  description?: string;
}

export interface WorkflowDef {
  kind: "yaml";
  name: string;
  description?: string;
  inputs: Record<string, InputDef>;
  budget?: { usd: number };
  steps: StepDef[];
  /** The run's final output: a template rendered at the end. Default: the last step's output. */
  output?: unknown;
  /** Where the file came from: an absolute path, or "builtin:<name>". */
  source: string;
  /** sha256 of the file text, to warn when a resumed run's file changed. */
  digest: string;
}

/** A workflow file with problems. `problems` holds one line per problem, each starting with its YAML path. */
export class WorkflowError extends Error {
  constructor(
    readonly source: string,
    readonly problems: string[],
  ) {
    super(`${source}: ${problems.length === 1 ? problems[0] : `${problems.length} problems:\n${problems.map((p) => `  - ${p}`).join("\n")}`}`);
    this.name = "WorkflowError";
  }
}

export function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Checker {
  readonly problems: string[] = [];

  add(path: string, msg: string): void {
    this.problems.push(path ? `${path}: ${msg}` : msg);
  }

  template(path: string, value: unknown): void {
    if (typeof value !== "string") return;
    try {
      checkTemplate(value);
    } catch (error) {
      this.add(path, error instanceof Error ? error.message : String(error));
    }
  }

  unknownKeys(path: string, obj: Obj, allowed: readonly string[]): void {
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) this.add(path, `unknown field "${key}"`);
  }

  budget(path: string, value: unknown): { usd: number } | undefined {
    if (value === undefined) return undefined;
    if (!isObj(value) || typeof value.usd !== "number" || !(value.usd > 0)) {
      this.add(path, "must be { usd: <positive number> }");
      return undefined;
    }
    return { usd: value.usd };
  }

  condition(path: string, value: unknown): string | boolean | undefined {
    if (value === undefined) return undefined;
    if (typeof value === "boolean") return value;
    if (typeof value !== "string") {
      this.add(path, "must be an expression or true/false");
      return undefined;
    }
    try {
      if (value.includes("{{")) checkTemplate(value);
      else checkTemplate(`{{${value}}}`);
    } catch (error) {
      this.add(path, error instanceof Error ? error.message : String(error));
    }
    return value;
  }

  /** `live: {apps: [a, b]}`, `{apps: all}` or `{apps: "a,b"}`. */
  private liveField(path: string, raw: unknown): { apps: string[] | "all" } | undefined {
    const apps = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { apps?: unknown }).apps : undefined;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) this.unknownKeys(path, raw as Record<string, unknown>, ["apps"]);
    if (apps === "all") return { apps: "all" };
    const list = typeof apps === "string" ? apps.split(",") : Array.isArray(apps) && apps.every((a) => typeof a === "string") ? (apps as string[]) : undefined;
    const clean = list?.map((a) => a.trim()).filter(Boolean);
    if (!clean?.length) {
      this.add(`${path}.apps`, 'must name the apps: a list, "a,b" or all');
      return undefined;
    }
    return { apps: clean };
  }

  agentFields(path: string, s: Obj): AgentFields {
    const out: AgentFields = {};
    if (s.agent !== undefined) {
      if (typeof s.agent === "string" && s.agent) out.agent = s.agent;
      else this.add(`${path}.agent`, "must be an agent name");
    }
    if (s.model !== undefined) {
      const m = this.modelRef(`${path}.model`, s.model, true);
      if (m !== undefined) out.model = m;
    }
    if (s.tools !== undefined) {
      const list = typeof s.tools === "string" ? s.tools.split(/[\s,]+/).filter(Boolean) : s.tools;
      if (Array.isArray(list) && list.every((t) => typeof t === "string")) out.tools = list as string[];
      else this.add(`${path}.tools`, "must be a list of tool names");
    }
    if (s.mode !== undefined) {
      if (MODES.includes(s.mode as PermissionMode)) out.mode = s.mode as PermissionMode;
      else this.add(`${path}.mode`, `must be one of ${MODES.join(", ")}`);
    }
    const budget = this.budget(`${path}.budget`, s.budget);
    if (budget) out.budget = budget;
    if (s.output !== undefined) {
      if (isObj(s.output)) out.output = s.output;
      else this.add(`${path}.output`, "must be a JSON schema object");
    }
    if (isAcpAgentName(out.agent)) {
      if (s.tools !== undefined) this.add(`${path}.tools`, `does not apply to the external agent "${out.agent}", which uses its own tools`);
      if (s.model !== undefined) this.add(`${path}.model`, `does not apply to the external agent "${out.agent}", which uses its own model`);
    }
    return out;
  }

  /** A model reference, or (when `list` is allowed) a non-empty list of them: a fallback chain. */
  modelRef(path: string, value: unknown, list: boolean): string | string[] | undefined {
    if (typeof value === "string" && value.trim()) {
      this.template(path, value);
      return value.trim();
    }
    if (list && Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && v.trim())) {
      for (const [i, v] of (value as string[]).entries()) this.template(`${path}[${i}]`, v);
      return value.length === 1 ? (value[0] as string).trim() : (value as string[]).map((v) => v.trim());
    }
    this.add(path, list ? "must be a model name or a list of them (a fallback chain)" : "must be a model name");
    return undefined;
  }

  /** A list of model references for council and arena. */
  modelList(path: string, value: unknown): string[] {
    if (!Array.isArray(value) || value.length < 2 || !value.every((v) => typeof v === "string" && v.trim())) {
      this.add(path, "must be a list of at least two model names");
      return [];
    }
    return (value as string[]).map((v) => v.trim());
  }

  toolCall(path: string, value: unknown): ToolCallSpec | undefined {
    if (typeof value === "string") {
      this.template(path, value);
      return { tool: "bash", args: { command: value } };
    }
    if (!isObj(value)) {
      this.add(path, "must be { tool, args } or a shell command");
      return undefined;
    }
    this.unknownKeys(path, value, ["tool", "args"]);
    if (typeof value.tool !== "string" || !value.tool) this.add(`${path}.tool`, "must be a tool name");
    if (value.args !== undefined && !isObj(value.args)) this.add(`${path}.args`, "must be an object");
    const problem = checkDeep(value.args);
    if (problem) this.add(`${path}.args`, problem);
    return { tool: String(value.tool ?? ""), args: isObj(value.args) ? value.args : {} };
  }

  steps(path: string, value: unknown): StepDef[] {
    if (!Array.isArray(value) || value.length === 0) {
      this.add(path, "must be a non-empty list of steps");
      return [];
    }
    const seen = new Set<string>();
    const out: StepDef[] = [];
    value.forEach((raw, i) => {
      const step = this.step(`${path}[${i}]`, raw);
      if (!step) return;
      if (seen.has(step.id)) this.add(`${path}[${i}].id`, `"${step.id}" is used by an earlier step at this level`);
      seen.add(step.id);
      out.push(step);
    });
    return out;
  }

  step(path: string, raw: unknown, defaultId?: string): StepDef | undefined {
    if (!isObj(raw)) {
      this.add(path, "must be a step (a mapping)");
      return undefined;
    }
    const kinds = [...STEP_KINDS, ...SHORTHAND_KINDS].filter((k) => raw[k] !== undefined);
    const id = raw.id ?? defaultId;
    let ok = true;
    if (typeof id !== "string" || !ID.test(id)) {
      this.add(`${path}.id`, id === undefined ? "is required" : "may hold only letters, digits, - and _");
      ok = false;
    }
    if (kinds.length !== 1) {
      this.add(path, `needs exactly one of ${[...STEP_KINDS, ...SHORTHAND_KINDS].join(", ")}${kinds.length > 1 ? ` (found ${kinds.join(", ")})` : ""}`);
      return undefined;
    }
    const base: StepBase = { id: String(id) };
    const cond = this.condition(`${path}.if`, raw.if);
    if (cond !== undefined) base.if = cond;
    if (raw["continue-on-error"] !== undefined) {
      if (typeof raw["continue-on-error"] === "boolean") base.continueOnError = raw["continue-on-error"];
      else this.add(`${path}.continue-on-error`, "must be true or false");
    }
    const common = ["id", "if", "continue-on-error"];
    const agentKeys = ["agent", "model", "tools", "mode", "budget", "output"];
    const kind = kinds[0]!;
    let step: StepDef | undefined;
    switch (kind) {
      case "council":
      case "arena":
      case "architect": {
        this.unknownKeys(path, raw, [...common, kind]);
        step = this.shorthand(path, base, kind, raw[kind]);
        break;
      }
      case "prompt": {
        this.unknownKeys(path, raw, [...common, "prompt", "worktree", "second_opinion", "live", ...agentKeys]);
        if (typeof raw.prompt !== "string" || !raw.prompt.trim()) this.add(`${path}.prompt`, "must be text");
        else this.template(`${path}.prompt`, raw.prompt);
        if (raw.worktree !== undefined && typeof raw.worktree !== "boolean") this.add(`${path}.worktree`, "must be true or false");
        const live = raw.live === undefined ? undefined : this.liveField(`${path}.live`, raw.live);
        const prompt: PromptStep = { ...base, kind, prompt: String(raw.prompt ?? ""), ...this.agentFields(path, raw), ...(raw.worktree === true ? { worktree: true } : {}), ...(live ? { live } : {}) };
        step = raw.second_opinion === undefined ? prompt : this.secondOpinion(`${path}.second_opinion`, prompt, raw.second_opinion);
        break;
      }
      case "run": {
        this.unknownKeys(path, raw, [...common, "run"]);
        const call = this.toolCall(`${path}.run`, raw.run);
        if (call) step = { ...base, kind, ...call };
        break;
      }
      case "parallel": {
        this.unknownKeys(path, raw, [...common, "parallel"]);
        step = { ...base, kind, steps: this.steps(`${path}.parallel`, raw.parallel) };
        break;
      }
      case "foreach": {
        this.unknownKeys(path, raw, [...common, "foreach", "as", "step", "sequential"]);
        const items = raw.foreach;
        if (typeof items === "string") this.template(`${path}.foreach`, items.includes("{{") ? items : `{{${items}}}`);
        else if (!Array.isArray(items)) this.add(`${path}.foreach`, "must be an expression giving a list, or a list");
        const as = raw.as ?? "item";
        if (typeof as !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(as) || RESERVED_NAMES.has(as)) {
          this.add(`${path}.as`, 'must be a plain name other than "inputs", "steps" or "loop"');
        }
        if (raw.sequential !== undefined && typeof raw.sequential !== "boolean") this.add(`${path}.sequential`, "must be true or false");
        if (raw.step === undefined) this.add(`${path}.step`, "is required: the step to run for each item");
        const inner = raw.step === undefined ? undefined : this.step(`${path}.step`, raw.step, "each");
        const itemsValue = typeof items === "string" ? (items.includes("{{") ? items : `{{${items}}}`) : Array.isArray(items) ? items : [];
        if (inner) step = { ...base, kind, items: itemsValue, as: String(as), step: inner, ...(raw.sequential === true ? { sequential: true } : {}) };
        break;
      }
      case "loop": {
        this.unknownKeys(path, raw, [...common, "loop"]);
        const loop = raw.loop;
        if (!isObj(loop)) {
          this.add(`${path}.loop`, "must be { max, until?, steps }");
          break;
        }
        this.unknownKeys(`${path}.loop`, loop, ["max", "until", "steps"]);
        const max = loop.max;
        if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_LOOP) {
          this.add(`${path}.loop.max`, max === undefined ? `is required (1 to ${MAX_LOOP})` : `must be a whole number from 1 to ${MAX_LOOP}`);
        }
        const until = this.condition(`${path}.loop.until`, loop.until);
        const steps = this.steps(`${path}.loop.steps`, loop.steps);
        step = { ...base, kind, max: typeof max === "number" ? max : 1, ...(until !== undefined ? { until } : {}), steps };
        break;
      }
      case "gate": {
        this.unknownKeys(path, raw, [...common, "gate"]);
        const gate = raw.gate;
        if (!isObj(gate)) {
          this.add(`${path}.gate`, "must be { approval } , { run } or { review }");
          break;
        }
        const types = (["approval", "run", "review"] as const).filter((k) => gate[k] !== undefined);
        if (types.length !== 1) {
          this.add(`${path}.gate`, "needs exactly one of approval, run, review");
          break;
        }
        const type = types[0]!;
        this.unknownKeys(`${path}.gate`, gate, [type]);
        if (type === "approval") {
          if (typeof gate.approval !== "string" || !gate.approval.trim()) this.add(`${path}.gate.approval`, "must be the question to ask");
          else this.template(`${path}.gate.approval`, gate.approval);
          step = { ...base, kind, gate: { type, text: String(gate.approval ?? "") } };
        } else if (type === "run") {
          const call = this.toolCall(`${path}.gate.run`, gate.run);
          if (call) step = { ...base, kind, gate: { type, ...call } };
        } else {
          const review = gate.review;
          if (!isObj(review)) {
            this.add(`${path}.gate.review`, "must be { prompt, agent?, model? }");
            break;
          }
          this.unknownKeys(`${path}.gate.review`, review, ["prompt", ...agentKeys]);
          if (typeof review.prompt !== "string" || !review.prompt.trim()) this.add(`${path}.gate.review.prompt`, "must be text");
          else this.template(`${path}.gate.review.prompt`, review.prompt);
          step = { ...base, kind, gate: { type, prompt: String(review.prompt ?? ""), ...this.agentFields(`${path}.gate.review`, review) } };
        }
        break;
      }
      case "routine": {
        this.unknownKeys(path, raw, [...common, "routine", "with"]);
        if (typeof raw.routine !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(raw.routine)) this.add(`${path}.routine`, "must be the name of one of your routines");
        if (raw.with !== undefined && !isObj(raw.with)) this.add(`${path}.with`, "must be a mapping of what the routine needs");
        const problem = checkDeep(raw.with);
        if (problem) this.add(`${path}.with`, problem);
        step = { ...base, kind, routine: String(raw.routine ?? ""), values: isObj(raw.with) ? raw.with : {} };
        break;
      }
      case "workflow": {
        this.unknownKeys(path, raw, [...common, "workflow", "inputs"]);
        if (typeof raw.workflow !== "string" || !raw.workflow) this.add(`${path}.workflow`, "must be a file path or a built-in workflow's name");
        if (raw.inputs !== undefined && !isObj(raw.inputs)) this.add(`${path}.inputs`, "must be a mapping");
        const problem = checkDeep(raw.inputs);
        if (problem) this.add(`${path}.inputs`, problem);
        step = { ...base, kind, file: String(raw.workflow ?? ""), inputs: isObj(raw.inputs) ? raw.inputs : {} };
        break;
      }
    }
    return ok ? step : undefined;
  }

  /**
   * council, arena and architect: a one-iteration loop holding the expanded steps, whose
   * `result` picks the output. Paths are `<id>[0].<inner>`, so resume works as for any loop.
   */
  shorthand(path: string, base: StepBase, kind: (typeof SHORTHAND_KINDS)[number], spec: unknown): LoopStep | undefined {
    const at = `${path}.${kind}`;
    if (!isObj(spec)) {
      this.add(at, kind === "architect" ? "must be { planner, editor, prompt }" : "must be { models, prompt, … }");
      return undefined;
    }
    const prompt = typeof spec.prompt === "string" && spec.prompt.trim() ? spec.prompt : undefined;
    if (!prompt) this.add(`${at}.prompt`, "must be text");
    else this.template(`${at}.prompt`, prompt);
    const shared = (keys: string[]): AgentFields => {
      const picked: Obj = {};
      for (const k of keys) if (spec[k] !== undefined) picked[k] = spec[k];
      return this.agentFields(at, picked);
    };
    const loop = (steps: StepDef[], result: unknown): LoopStep => ({ ...base, kind: "loop", max: 1, steps, result });
    if (kind === "architect") {
      this.unknownKeys(at, spec, ["planner", "editor", "prompt", "agent", "tools", "mode", "budget", "worktree"]);
      const planner = spec.planner === undefined ? undefined : this.modelRef(`${at}.planner`, spec.planner, true);
      const editor = spec.editor === undefined ? undefined : this.modelRef(`${at}.editor`, spec.editor, true);
      if (spec.worktree !== undefined && typeof spec.worktree !== "boolean") this.add(`${at}.worktree`, "must be true or false");
      const fields = shared(["agent", "tools", "mode", "budget"]);
      const plan: PromptStep = {
        id: "plan",
        kind: "prompt",
        agent: "explore",
        ...(planner !== undefined ? { model: planner } : {}),
        prompt: `${prompt ?? ""}\n\nYou are the architect. Read the relevant code and write a precise plan for the change: the files to change and, for each, exactly what to do. Do not change any files; an editor will carry out your plan.`,
      };
      const edit: PromptStep = {
        id: "edit",
        kind: "prompt",
        ...fields,
        ...(editor !== undefined ? { model: editor } : {}),
        ...(spec.worktree === true ? { worktree: true } : {}),
        prompt: `${prompt ?? ""}\n\nCarry out this plan from the architect, adjusting it only where the code shows it is wrong:\n{{ steps.plan.output }}\n\nWhen you are done, say briefly what you changed.`,
      };
      return loop([plan, edit], "{{ steps.edit.output }}");
    }
    this.unknownKeys(at, spec, ["models", "prompt", kind === "council" ? "synthesise" : "judge", ...(kind === "council" ? ["synthesize"] : []), "agent", "tools", "mode", "budget", "output", ...(kind === "arena" ? ["worktree"] : [])]);
    const models = this.modelList(`${at}.models`, spec.models);
    const fields = shared(["agent", "tools", "mode", "budget", "output"]);
    if (isAcpAgentName(fields.agent)) this.add(`${at}.agent`, `cannot be an external agent; name agents as models instead (agent/<id>)`);
    if (spec.worktree !== undefined && typeof spec.worktree !== "boolean") this.add(`${at}.worktree`, "must be true or false");
    const ids = memberIds(models);
    const members: PromptStep[] = models.map((model, i) => ({
      id: ids[i]!,
      kind: "prompt",
      agent: "explore",
      ...fields,
      model,
      ...(spec.worktree === true ? { worktree: true } : {}),
      prompt: prompt ?? "",
    }));
    const answers: ParallelStep = { id: "answers", kind: "parallel", steps: members };
    const listing = models.map((m, i) => `## Answer ${i + 1} (${m}, id ${ids[i]})\n{{ steps.answers.output['${ids[i]}'] }}`).join("\n\n");
    if (kind === "council") {
      const raw = spec.synthesise ?? spec.synthesize;
      const synth = raw === undefined ? undefined : this.modelRef(`${at}.synthesise`, raw, true);
      const synthesis: PromptStep = {
        id: "synthesis",
        kind: "prompt",
        agent: "explore",
        ...(synth !== undefined ? { model: synth } : {}),
        ...(fields.output ? { output: fields.output } : {}),
        prompt: `Several models were asked the same question independently. Write the best single answer: keep what they agree on, settle their disagreements with reasons (check the code where it helps), and say what is still uncertain.\n\n# Question\n${prompt ?? ""}\n\n# Answers\n${listing}`,
      };
      return loop([answers, synthesis], "{{ steps.synthesis.output }}");
    }
    const judgeRaw = spec.judge;
    const judge = judgeRaw === undefined ? undefined : this.modelRef(`${at}.judge`, judgeRaw, true);
    if (judge === undefined) return loop([answers], { answers: "{{ steps.answers.output }}" });
    const ranking: PromptStep = {
      id: "judge",
      kind: "prompt",
      agent: "explore",
      model: judge,
      output: {
        type: "object",
        properties: { ranking: { type: "array", items: { type: "string", enum: ids } }, reasons: { type: "string" } },
        required: ["ranking", "reasons"],
      },
      prompt: `Judge these answers to the same task. Rank them from best to worst by their ids and give your reasons.\n\n# Task\n${prompt ?? ""}\n\n# Answers\n${listing}`,
    };
    return loop([answers, ranking], { answers: "{{ steps.answers.output }}", ranking: "{{ steps.judge.output }}" });
  }

  /** `second_opinion: {model}` on a prompt step: the step, then a reviewer gate whose verdict can fail it. */
  secondOpinion(path: string, step: PromptStep, spec: unknown): LoopStep | undefined {
    const value = typeof spec === "string" ? { model: spec } : spec;
    if (!isObj(value)) {
      this.add(path, "must be { model, prompt? }");
      return undefined;
    }
    this.unknownKeys(path, value, ["model", "prompt"]);
    const model = value.model === undefined ? undefined : this.modelRef(`${path}.model`, value.model, true);
    if (value.prompt !== undefined && typeof value.prompt !== "string") this.add(`${path}.prompt`, "must be text");
    else if (typeof value.prompt === "string") this.template(`${path}.prompt`, value.prompt);
    const { id: _id, if: _if, continueOnError: _c, ...rest } = step;
    const inner: PromptStep = { ...rest, id: "step" };
    const focus = typeof value.prompt === "string" ? `\n\n${value.prompt}` : "";
    const review: GateStep = {
      id: "second-opinion",
      kind: "gate",
      gate: {
        type: "review",
        agent: "explore",
        ...(model !== undefined ? { model } : {}),
        prompt: `Give a second opinion on another agent's work. Its task was:\n${step.prompt}\n\nIts reply:\n{{ steps.step.output }}\n\nCheck the work itself (read the files it changed; run git diff if it edited this folder) for bugs and for anything the task asked that is not done.${focus}\nEnd with exactly one line: VERDICT: approve or VERDICT: reject.`,
      },
    };
    const base: StepBase = { id: step.id, ...(step.if !== undefined ? { if: step.if } : {}), ...(step.continueOnError !== undefined ? { continueOnError: step.continueOnError } : {}) };
    return { ...base, kind: "loop", max: 1, steps: [inner, review], result: "{{ steps.step.output }}" };
  }

  inputs(value: unknown): Record<string, InputDef> {
    if (value === undefined) return {};
    if (!isObj(value)) {
      this.add("inputs", "must be a mapping of input names");
      return {};
    }
    const out: Record<string, InputDef> = {};
    const types: InputType[] = ["string", "number", "boolean", "array", "object"];
    for (const [name, raw] of Object.entries(value)) {
      const path = `inputs.${name}`;
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) this.add(path, "input names may hold only letters, digits, - and _");
      const spec: Obj = typeof raw === "string" ? { type: raw } : raw === null ? {} : isObj(raw) ? raw : {};
      if (!isObj(raw) && typeof raw !== "string" && raw !== null) this.add(path, "must be { type, required?, default? }");
      this.unknownKeys(path, spec, ["type", "required", "default", "description"]);
      const def: InputDef = {};
      if (spec.type !== undefined) {
        if (types.includes(spec.type as InputType)) def.type = spec.type as InputType;
        else this.add(`${path}.type`, `must be one of ${types.join(", ")}`);
      }
      if (spec.required !== undefined) {
        if (typeof spec.required === "boolean") def.required = spec.required;
        else this.add(`${path}.required`, "must be true or false");
      }
      if (spec.default !== undefined) def.default = spec.default;
      if (typeof spec.description === "string") def.description = spec.description;
      out[name] = def;
    }
    return out;
  }
}

/** Parse and check a YAML workflow. Throws WorkflowError listing every problem. */
export function parseWorkflow(text: string, source: string): WorkflowDef {
  const doc = parseDocument(text, { prettyErrors: false });
  if (doc.errors.length > 0) throw new WorkflowError(source, doc.errors.map((e) => `YAML: ${e.message.split("\n")[0]}`));
  const raw: unknown = doc.toJS();
  if (!isObj(raw)) throw new WorkflowError(source, ["the file must be a mapping with name and steps"]);
  const c = new Checker();
  c.unknownKeys("", raw, ["name", "description", "inputs", "budget", "steps", "output"]);
  let name = raw.name;
  if (name === undefined) name = source.startsWith("builtin:") ? source.slice(8) : basename(source, extname(source));
  if (typeof name !== "string" || !ID.test(name)) c.add("name", "must hold only letters, digits, - and _");
  if (raw.description !== undefined && typeof raw.description !== "string") c.add("description", "must be text");
  const inputs = c.inputs(raw.inputs);
  const budget = c.budget("budget", raw.budget);
  const steps = c.steps("steps", raw.steps);
  if (raw.output !== undefined) {
    const problem = checkDeep(raw.output);
    if (problem) c.add("output", problem);
  }
  if (c.problems.length > 0) throw new WorkflowError(source, c.problems);
  return {
    kind: "yaml",
    name: String(name),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    inputs,
    ...(budget ? { budget } : {}),
    steps,
    ...(raw.output !== undefined ? { output: raw.output } : {}),
    source,
    digest: digestOf(text),
  };
}

/**
 * Check given inputs against the declared ones: defaults filled in, strings from the
 * command line coerced ("3" to 3 for a number, "true" to true for a boolean, JSON for lists
 * and objects). Throws WorkflowError for missing required inputs, bad values and unknown names.
 */
export function applyInputs(def: Pick<WorkflowDef, "inputs" | "source">, given: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(def.inputs)) {
    let value = given[name] !== undefined ? given[name] : spec.default;
    if (value === undefined) {
      if (spec.required) problems.push(`inputs.${name}: is required`);
      continue;
    }
    const coerced = coerce(value, spec.type);
    if (coerced.error) problems.push(`inputs.${name}: ${coerced.error}`);
    else value = coerced.value;
    out[name] = value;
  }
  const declared = Object.keys(def.inputs);
  for (const name of Object.keys(given)) {
    if (!(name in def.inputs)) problems.push(`inputs.${name}: unknown input${declared.length ? ` (this workflow takes ${declared.join(", ")})` : " (this workflow takes none)"}`);
  }
  if (problems.length > 0) throw new WorkflowError(def.source, problems);
  return out;
}

function coerce(value: unknown, type: InputType | undefined): { value?: unknown; error?: string } {
  switch (type) {
    case undefined:
      return { value };
    case "string":
      return typeof value === "string" ? { value } : typeof value === "number" || typeof value === "boolean" ? { value: String(value) } : { error: "must be text" };
    case "number": {
      if (typeof value === "number" && Number.isFinite(value)) return { value };
      if (typeof value === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return { value: Number(value) };
      return { error: "must be a number" };
    }
    case "boolean": {
      if (typeof value === "boolean") return { value };
      if (value === "true" || value === "yes" || value === "1") return { value: true };
      if (value === "false" || value === "no" || value === "0") return { value: false };
      return { error: "must be true or false" };
    }
    case "array":
    case "object": {
      let v = value;
      if (typeof v === "string") {
        try {
          v = JSON.parse(v);
        } catch {
          return { error: `must be ${type === "array" ? "a JSON list" : "a JSON object"}` };
        }
      }
      if (type === "array" ? Array.isArray(v) : isObj(v)) return { value: v };
      return { error: `must be ${type === "array" ? "a list" : "an object"}` };
    }
  }
}

/** Step ids for council and arena members, from their model references: "opus", "role-planner", "gemini-2". */
function memberIds(models: string[]): string[] {
  const used = new Map<string, number>();
  return models.map((m) => {
    const base = m.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "model";
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  });
}

/**
 * Where in the YAML each problem is, for an editor (Phase 7 §8): a problem's path
 * ("steps[2].prompt") is looked up in the document; YAML errors carry their own position.
 * Lines are 1-based; a problem whose path cannot be found has none.
 */
export function locateProblems(text: string, problems: readonly string[]): { text: string; line?: number }[] {
  const doc = parseDocument(text, { prettyErrors: false, keepSourceTokens: false });
  const lineOf = (offset: number) => text.slice(0, offset).split("\n").length;
  const yamlErrors = doc.errors.map((e) => ({ text: `YAML: ${e.message.split("\n")[0]}`, line: lineOf(e.pos[0]) }));
  return problems.map((problem) => {
    const fromYaml = yamlErrors.find((e) => e.text === problem);
    if (fromYaml) return fromYaml;
    const colon = problem.indexOf(": ");
    const path = colon > 0 ? problem.slice(0, colon) : "";
    if (!path || /\s/.test(path)) return { text: problem };
    const keys: (string | number)[] = [];
    for (const m of path.matchAll(/([^.[\]]+)|\[(\d+)\]/g)) keys.push(m[2] !== undefined ? Number(m[2]) : m[1]!);
    // The deepest node that exists along the path.
    for (let n = keys.length; n > 0; n--) {
      const node = doc.getIn(keys.slice(0, n), true) as { range?: [number, number, number] } | undefined;
      if (node && typeof node === "object" && node.range) return { text: problem, line: lineOf(node.range[0]) };
    }
    return { text: problem };
  });
}
