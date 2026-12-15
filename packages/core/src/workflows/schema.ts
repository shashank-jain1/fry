import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { parseDocument } from "yaml";
import type { PermissionMode } from "../permissions.js";
import { checkDeep, checkTemplate } from "./expr.js";

/**
 * Workflow definitions (docs/phases/phase-3-extensibility.md §8.1–8.2): the types, and a
 * parser that reports every problem in a file at once, each with its YAML path.
 */

export const STEP_KINDS = ["prompt", "run", "parallel", "foreach", "loop", "gate", "workflow"] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const MAX_LOOP = 50;
const ID = /^[a-zA-Z0-9_-]+$/;
const MODES: PermissionMode[] = ["plan", "ask", "auto-edit", "full"];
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
  /** "explore", "general" (the default) or a custom agent's name. */
  agent?: string;
  /** Model reference, resolved by the host. */
  model?: string;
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
}

export interface ToolCallSpec {
  tool: string;
  args: Record<string, unknown>;
}

export interface RunStep extends StepBase, ToolCallSpec {
  kind: "run";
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

export type StepDef = PromptStep | RunStep | ParallelStep | ForeachStep | LoopStep | GateStep | WorkflowStep;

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

  agentFields(path: string, s: Obj): AgentFields {
    const out: AgentFields = {};
    if (s.agent !== undefined) {
      if (typeof s.agent === "string" && s.agent) out.agent = s.agent;
      else this.add(`${path}.agent`, "must be an agent name");
    }
    if (s.model !== undefined) {
      if (typeof s.model === "string" && s.model) out.model = s.model;
      else this.add(`${path}.model`, "must be a model name");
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
    return out;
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
    const kinds = STEP_KINDS.filter((k) => raw[k] !== undefined);
    const id = raw.id ?? defaultId;
    let ok = true;
    if (typeof id !== "string" || !ID.test(id)) {
      this.add(`${path}.id`, id === undefined ? "is required" : "may hold only letters, digits, - and _");
      ok = false;
    }
    if (kinds.length !== 1) {
      this.add(path, `needs exactly one of ${STEP_KINDS.join(", ")}${kinds.length > 1 ? ` (found ${kinds.join(", ")})` : ""}`);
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
      case "prompt": {
        this.unknownKeys(path, raw, [...common, "prompt", ...agentKeys]);
        if (typeof raw.prompt !== "string" || !raw.prompt.trim()) this.add(`${path}.prompt`, "must be text");
        else this.template(`${path}.prompt`, raw.prompt);
        step = { ...base, kind, prompt: String(raw.prompt ?? ""), ...this.agentFields(path, raw) };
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
