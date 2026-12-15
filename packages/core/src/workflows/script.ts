import { readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ScriptWorkflow, WorkflowApi } from "./engine.js";
import { digestOf, type InputDef, WorkflowError } from "./schema.js";

/**
 * Script workflows (docs/phases/phase-3-extensibility.md §8.6): a `.mjs` file whose default
 * export is `async (wf) => output`. It may also export `name`, `description`, `inputs` (same
 * shape as a YAML workflow's) and `budget` ({ usd }).
 *
 * TRUST: loading a script runs its code in this process, with the user's rights. This
 * function does not check trust; the caller must only load scripts from trusted folders
 * (user config, or a project after `fry trust`). findWorkflows lists project scripts only
 * when told the folder is trusted.
 *
 * The run itself goes through the same engine as YAML: `wf.agent`, `wf.tool` and `wf.gate`
 * each take a step id first, which is logged as the step path and is the resume key.
 */
export async function loadScriptWorkflow(file: string): Promise<ScriptWorkflow> {
  const path = resolve(file);
  const text = readFileSync(path, "utf8");
  // A query string busts the module cache, so an edited script is loaded afresh.
  const url = `${pathToFileURL(path).href}?v=${statSync(path).mtimeMs}-${digestOf(text).slice(0, 8)}`;
  const mod = (await import(url)) as {
    default?: unknown;
    name?: unknown;
    description?: unknown;
    inputs?: unknown;
    budget?: unknown;
  };
  if (typeof mod.default !== "function") throw new WorkflowError(path, ["the module must export a default async function (wf) => output"]);
  const run = mod.default as (wf: WorkflowApi) => Promise<unknown>;
  const name = typeof mod.name === "string" && mod.name ? mod.name : basename(path, extname(path));
  const budget = mod.budget as { usd?: unknown } | undefined;
  return {
    kind: "script",
    name,
    ...(typeof mod.description === "string" ? { description: mod.description } : {}),
    ...(isInputs(mod.inputs) ? { inputs: mod.inputs } : {}),
    ...(budget && typeof budget.usd === "number" && budget.usd > 0 ? { budget: { usd: budget.usd } } : {}),
    source: path,
    digest: digestOf(text),
    run: (wf) => run(wf),
  };
}

function isInputs(value: unknown): value is Record<string, InputDef> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "object" && v !== null);
}
