import { changedBySession } from "../trust.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { BUILTIN_WORKFLOWS } from "./builtin.js";
import type { ScriptWorkflow } from "./engine.js";
import { goalWorkflow } from "./goal.js";
import { managerWorkflow } from "./manager.js";
import { parseWorkflow, type WorkflowDef } from "./schema.js";
import { loadScriptWorkflow } from "./script.js";

/**
 * Finding workflows (docs/phases/phase-3-extensibility.md §2, §8.7): `.fry/workflows/*.yaml`,
 * `*.yml` and `*.mjs` from the working directory up to the repository root (nearest first),
 * then `<configDir>/workflows`, then the built-ins. The first definition of a name wins.
 * Project scripts are code, so they are listed only when the folder is trusted.
 */

/** Built-in workflows written as code: manager mode and goal mode (Phase 4 §7, §9). */
export const BUILTIN_SCRIPTS: Record<string, ScriptWorkflow> = {
  goal: goalWorkflow,
  manager: managerWorkflow,
};

export interface WorkflowEntry {
  name: string;
  /** Absolute file path, or "builtin:<name>". */
  source: string;
  kind: "yaml" | "script" | "builtin";
  scope: "project" | "user" | "builtin";
  description?: string;
}

export interface WorkflowListing {
  workflows: WorkflowEntry[];
  /** Files not listed, each with the reason: untrusted scripts, parse errors, lost name clashes. */
  skipped: { source: string; reason: string }[];
}

export interface FindOptions {
  cwd: string;
  configDir: string;
  /** Whether the project folder is trusted (`fry trust`); project scripts load only then. */
  trusted: boolean;
}

export function findWorkflows(opts: FindOptions): WorkflowListing {
  const workflows: WorkflowEntry[] = [];
  const skipped: WorkflowListing["skipped"] = [];
  const byName = new Map<string, WorkflowEntry>();
  const add = (entry: WorkflowEntry) => {
    const winner = byName.get(entry.name);
    if (winner) {
      skipped.push({ source: entry.source, reason: `the name "${entry.name}" is already taken by ${winner.source}` });
      return;
    }
    byName.set(entry.name, entry);
    workflows.push(entry);
  };
  const scan = (dir: string, scope: "project" | "user") => {
    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => /\.(ya?ml|mjs)$/.test(f)).sort();
    } catch {
      return;
    }
    for (const file of files) {
      const source = join(dir, file);
      if (file.endsWith(".mjs")) {
        if (scope === "project" && !opts.trusted) {
          skipped.push({ source, reason: "script workflows in a project run only in a trusted folder (fry trust)" });
          continue;
        }
        if (scope === "project" && changedBySession(opts.configDir, source)) {
          skipped.push({ source, reason: "a Fry session changed this script; read it, then run `fry trust` to accept it" });
          continue;
        }
        const description = scriptDescription(source);
        add({ name: basename(file, ".mjs"), source, kind: "script", scope, ...(description ? { description } : {}) });
        continue;
      }
      try {
        const def = parseWorkflow(readFileSync(source, "utf8"), source);
        add({ name: def.name, source, kind: "yaml", scope, ...(def.description ? { description: def.description } : {}) });
      } catch (error) {
        skipped.push({ source, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  };
  for (const dir of projectDirs(opts.cwd)) scan(join(dir, ".fry", "workflows"), "project");
  if (opts.configDir) scan(join(opts.configDir, "workflows"), "user");
  for (const [name, text] of Object.entries(BUILTIN_WORKFLOWS)) {
    const description = parseWorkflow(text, `builtin:${name}`).description;
    add({ name, source: `builtin:${name}`, kind: "builtin", scope: "builtin", ...(description ? { description } : {}) });
  }
  for (const [name, def] of Object.entries(BUILTIN_SCRIPTS)) {
    add({ name, source: def.source, kind: "builtin", scope: "builtin", ...(def.description ? { description: def.description } : {}) });
  }
  return { workflows, skipped };
}

/**
 * Load a workflow by name (as listed by findWorkflows) or by file path. A script outside
 * the user's config folder loads only when `trusted` is set.
 */
export async function loadWorkflow(nameOrPath: string, opts: FindOptions): Promise<WorkflowDef | ScriptWorkflow> {
  const looksLikePath = /[\\/]/.test(nameOrPath) || /\.(ya?ml|mjs)$/.test(nameOrPath);
  if (looksLikePath) return loadFile(resolve(opts.cwd, nameOrPath), opts);
  if (nameOrPath.startsWith("builtin:")) {
    const script = BUILTIN_SCRIPTS[nameOrPath.slice(8)];
    if (script) return script;
    const text = BUILTIN_WORKFLOWS[nameOrPath.slice(8)];
    if (text === undefined) throw new Error(`No built-in workflow called "${nameOrPath.slice(8)}". Built-ins: ${[...Object.keys(BUILTIN_WORKFLOWS), ...Object.keys(BUILTIN_SCRIPTS)].join(", ")}.`);
    return parseWorkflow(text, nameOrPath);
  }
  const name = nameOrPath;
  const listing = findWorkflows(opts);
  const entry = listing.workflows.find((w) => w.name === name);
  if (!entry) {
    const blocked = listing.skipped.find((s) => basename(s.source, extname(s.source)) === name);
    if (blocked) throw new Error(`Workflow "${name}" was not loaded: ${blocked.reason}`);
    throw new Error(`No workflow called "${name}". Known: ${listing.workflows.map((w) => w.name).join(", ")}.`);
  }
  if (entry.kind === "builtin") return BUILTIN_SCRIPTS[entry.name] ?? parseWorkflow(BUILTIN_WORKFLOWS[entry.name]!, entry.source);
  return loadFile(entry.source, opts);
}

async function loadFile(path: string, opts: FindOptions): Promise<WorkflowDef | ScriptWorkflow> {
  if (!existsSync(path)) throw new Error(`No workflow file ${path}`);
  if (path.endsWith(".mjs")) {
    const userDir = opts.configDir ? resolve(opts.configDir) : undefined;
    const inUserDir = userDir !== undefined && !relative(userDir, path).startsWith("..");
    if (!opts.trusted && !inUserDir) throw new Error(`${path} is a script workflow; scripts run only in a trusted folder (fry trust).`);
    return loadScriptWorkflow(path);
  }
  return parseWorkflow(readFileSync(path, "utf8"), path);
}

/** The working directory and its parents up to the repository root, nearest first. */
function projectDirs(cwd: string): string[] {
  const dirs: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (existsSync(join(dir, ".git"))) return dirs;
    if (dirname(dir) === dir) return [resolve(cwd)];
  }
}

/** A script's `export const description = "…"`, read without running it. */
function scriptDescription(path: string): string | undefined {
  try {
    const m = /export\s+const\s+description\s*=\s*(["'`])((?:\\.|(?!\1).)*)\1/.exec(readFileSync(path, "utf8"));
    return m?.[2];
  } catch {
    return undefined;
  }
}
