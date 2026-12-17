import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUILTIN_WORKFLOWS,
  type EventLog,
  findWorkflows,
  type InputDef,
  loadWorkflow,
  locateProblems,
  type MemoryStore,
  type MemoryTarget,
  modelRef,
  agentParts,
  agentRecipe,
  parseWorkflow,
  providerRecipe,
  type StepDef,
  TaskBoard,
  WorkflowError,
  type ModelInfo,
} from "@fry/core";
import { projectRoot } from "../extensions.js";
import { type CommandContext, message, startWorkflow } from "./commands.js";
import type { GuiHost } from "./host.js";
import type { LiveSession } from "./live.js";
import type { RunRegistry } from "./runs.js";

/** Your messages in this session, newest last, for /rewind (§6). */
export function rewindPoints(live: LiveSession): { seq: number; ts: number; text: string; n: number }[] {
  let n = 0;
  const out: { seq: number; ts: number; text: string; n: number }[] = [];
  for (const e of live.session.events()) {
    if (e.type !== "user.message") continue;
    n++;
    out.push({ seq: e.seq, ts: e.ts, text: e.text.slice(0, 300), n });
  }
  return out;
}

/** The model picker's lists, as the TUI's /model builds them. */
export async function modelsView(host: GuiHost, live: LiveSession) {
  const provider = host.provider;
  const all = provider.listModels();
  const byProvider = new Map<string, ModelInfo[]>();
  for (const m of all) {
    if (m.provider === "agent") continue;
    byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
  }
  const providers = await Promise.all(
    [...byProvider]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(async ([id, models]) => {
        const ready = await provider.isConfigured(models[0]!);
        const recipe = providerRecipe(id);
        const needs = ready ? undefined : recipe?.agent ? { kind: "agent", agent: recipe.agent, text: `Signs in through agent/${recipe.agent}.` } : recipe && !recipe.keyWorks ? { kind: "login", text: recipe.note } : { kind: "key", text: "Needs an API key." };
        return {
          id,
          ready,
          ...(needs ? { needs } : {}),
          models: models.map((m) => ({ ref: modelRef(m), name: m.name, contextWindow: m.contextWindow, reasoning: m.reasoning, ...(m.cost ? { cost: m.cost } : {}) })),
        };
      }),
  );
  const agents = (host.agents?.() ?? all.filter((m) => m.provider === "agent").map((m) => ({ id: m.id, name: m.name, status: "ready" as const })))
    .filter((a) => a.status !== "unavailable")
    .map((a) => {
      const recipe = agentRecipe(a.id);
      return {
        id: a.id,
        ref: `agent/${a.id}`,
        name: a.name,
        status: a.status,
        ...("description" in a && a.description ? { description: a.description } : {}),
        ...(a.status !== "ready" ? { install: recipe?.packages ? `npm install -g ${recipe.packages.join(" ")}` : (("installHint" in a ? a.installHint : undefined) ?? "See the agent's own install guide.") } : {}),
      };
    });
  const current = live.session.model;
  return {
    current: modelRef(current),
    currentAgent: current.provider === "agent" ? agentParts(current).agentId : undefined,
    providers,
    agents,
    canSaveKey: host.saveKey !== undefined,
  };
}

/** Manager runs in this folder over the last week, as task cards (§7). */
export function boardFor(log: EventLog, cwd: string, runs: RunRegistry, now = Date.now()) {
  const week = now - 7 * 24 * 60 * 60_000;
  const rows = log.listSessions({ cwd, limit: 200 }).filter((r) => r.model === "workflow:manager" && r.updatedAt >= week);
  return {
    runs: rows.map((r) => {
      const events = log.events(r.id);
      const started = events.find((e) => e.type === "workflow.started");
      const finished = events.findLast((e) => e.type === "workflow.finished");
      const goal = started?.type === "workflow.started" && typeof started.inputs.goal === "string" ? started.inputs.goal : (r.title ?? "");
      return {
        runId: r.id,
        goal,
        updatedAt: r.updatedAt,
        status: finished?.type === "workflow.finished" ? finished.status : runs.isLive(r.id) ? "running" : "stopped",
        live: runs.isLive(r.id),
        tasks: TaskBoard.fromLog(log, r.id).rows(),
      };
    }),
  };
}

const TARGETS: MemoryTarget[] = ["user", "memory", "project"];

/** What Fry remembers, for the memory sheet. */
export function memoryView(memory: MemoryStore | undefined) {
  if (!memory) return { available: false, files: [] };
  return {
    available: true,
    files: memory
      .list()
      .filter((f) => f.exists || TARGETS.includes(f.target as MemoryTarget))
      .map((f) => ({ target: f.target, path: f.path, chars: f.chars, ...(f.cap ? { cap: f.cap } : {}), entries: f.target === "soul" || f.target === "fact" ? [] : f.entries, exists: f.exists })),
  };
}

memoryView.change = (memory: MemoryStore | undefined, body: Record<string, unknown>) => {
  if (!memory) return { level: "warning", text: "Memory is not available in this session." };
  const target = body.target as MemoryTarget;
  if (!TARGETS.includes(target)) return { level: "warning", text: "Choose user, memory or project." };
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) return { level: "warning", text: "Nothing to save." };
  try {
    if (body.action === "remove") return { level: "success", text: memory.remove(target, text) };
    return { level: "success", text: `${memory.add(target, text)}. New sessions will see it.` };
  } catch (error) {
    return { level: "warning", text: message(error) };
  }
};

/** One workflow run's steps, from the log, for the run viewer (§8). */
export function runView(log: EventLog, runId: string, runs: RunRegistry) {
  const row = log.getSession(runId) ?? log.findSession(runId);
  if (!row || !row.model.startsWith("workflow:")) return { found: false };
  const events = log.events(row.id).filter((e) => e.type === "workflow.started" || e.type === "workflow.step" || e.type === "workflow.finished");
  return { found: true, id: row.id, name: row.model.slice("workflow:".length), cwd: row.cwd, createdAt: row.createdAt, live: runs.isLive(row.id), events };
}

/** A workflow's steps as a tree, for the editor's preview and the run viewer's layout. */
export interface StepNode {
  id: string;
  kind: string;
  label: string;
  children?: StepNode[];
}

export function stepTree(steps: readonly StepDef[]): StepNode[] {
  return steps.map((s) => {
    const base = { id: s.id, kind: s.kind };
    switch (s.kind) {
      case "prompt":
        return { ...base, label: `${s.agent ?? "general"}${s.model ? ` · ${Array.isArray(s.model) ? s.model[0] : s.model}` : ""}: ${s.prompt.slice(0, 80)}` };
      case "run":
        return { ...base, label: `${s.tool} ${JSON.stringify(s.args).slice(0, 80)}` };
      case "gate":
        return { ...base, label: s.gate.type === "approval" ? `approval: ${s.gate.text.slice(0, 80)}` : `${s.gate.type}` };
      case "workflow":
        return { ...base, label: `workflow ${s.file}` };
      case "parallel":
        return { ...base, label: "in parallel", children: stepTree(s.steps) };
      case "loop":
        return { ...base, label: `loop, at most ${s.max}`, children: stepTree(s.steps) };
      case "foreach":
        return { ...base, label: `for each ${s.as}${s.sequential ? ", one at a time" : ""}`, children: stepTree([s.step]) };
      default:
        return { ...base, label: base.kind };
    }
  });
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const workflowRoutes = {
  async list(live: LiveSession) {
    const ctx = live.handle.workflowContext;
    if (!ctx) return { available: false, workflows: [], skipped: [] };
    const find = { cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted };
    const listing = findWorkflows(find);
    const workflows = await Promise.all(
      listing.workflows.map(async (w) => {
        let inputs: Record<string, InputDef> = {};
        try {
          const def = await loadWorkflow(w.source.startsWith("builtin:") || w.kind === "builtin" ? (w.source.startsWith("builtin:") ? w.source : w.name) : w.source, find);
          inputs = def.inputs ?? {};
        } catch {
          inputs = {};
        }
        return { ...w, inputs, editable: w.kind === "yaml" || (w.kind === "builtin" && w.source.startsWith("builtin:") && w.source.slice(8) in BUILTIN_WORKFLOWS) };
      }),
    );
    return { available: true, workflows, skipped: listing.skipped, trusted: ctx.trusted };
  },

  async run(ctx: CommandContext, body: Record<string, unknown>) {
    const name = typeof body.name === "string" ? body.name : "";
    if (!name) return { level: "warning", text: "Choose a workflow." };
    const inputs = body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs) ? (body.inputs as Record<string, unknown>) : {};
    return startWorkflow(ctx, name, inputs, body.resume === true);
  },

  validate(body: Record<string, unknown>) {
    const text = typeof body.text === "string" ? body.text : "";
    try {
      const def = parseWorkflow(text, "editor");
      return { ok: true, name: def.name, description: def.description, inputs: def.inputs, steps: stepTree(def.steps), problems: [] };
    } catch (error) {
      const problems = error instanceof WorkflowError ? locateProblems(text, error.problems) : [{ text: message(error) }];
      return { ok: false, problems };
    }
  },

  /** The YAML of a workflow, for the editor; scripts are not offered. */
  source(live: LiveSession, body: Record<string, unknown>) {
    const ctx = live.handle.workflowContext;
    if (!ctx) return { found: false };
    const name = typeof body.name === "string" ? body.name : "";
    const entry = findWorkflows({ cwd: ctx.cwd, configDir: ctx.configDir, trusted: ctx.trusted }).workflows.find((w) => w.name === name);
    if (!entry) return { found: false };
    if (entry.source.startsWith("builtin:")) {
      const text = BUILTIN_WORKFLOWS[entry.source.slice(8)];
      return text === undefined ? { found: false } : { found: true, name, scope: "builtin", text, readOnly: true };
    }
    if (entry.kind !== "yaml") return { found: true, name, scope: entry.scope, readOnly: true, text: "", note: "Script workflows are edited as files." };
    return { found: true, name, scope: entry.scope, text: readFileSync(entry.source, "utf8"), readOnly: false };
  },

  /** Save a YAML workflow to the project's or the user's workflows folder, never anywhere else. */
  save(live: LiveSession, body: Record<string, unknown>) {
    const ctx = live.handle.workflowContext;
    if (!ctx) return { level: "warning", text: "Workflows are not available here." };
    const text = typeof body.text === "string" ? body.text : "";
    const check = workflowRoutes.validate({ text });
    if (!check.ok) return { level: "warning", text: "Fix the problems first.", problems: check.problems };
    const name = check.name ?? "";
    if (!NAME.test(name)) return { level: "warning", text: "The workflow's name must be letters, digits, - and _." };
    const dir = body.scope === "user" ? join(ctx.configDir, "workflows") : join(projectRoot(ctx.cwd), ".fry", "workflows");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.yaml`);
    writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`);
    return { level: "success", text: `Saved ${file}.`, path: file };
  },
};
