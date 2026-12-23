/**
 * `fry agents [--all] [--refresh]` and the agent backend host the CLI and TUI share
 * (Phase 4 §5.2). Listing only looks at PATH: no agent is started, downloaded or installed.
 */
import { isOffline } from "./offline.js";
import { spawn } from "node:child_process";
import { AGENT_RECIPES, type AgentBackendHost, type AgentConfigEntry, type AgentSpec, agentRecipe, CLAUDE_LEAN_TOOLS, createAcpHost, discoverAgents, FRY_VERSION, type InstallPlan, installPlan, launchable, loadRegistry, refreshRegistry, registryAge, shellText } from "@fry/core";
import type { FryConfig } from "./config.js";

/**
 * Config with the `agents` section: `{ "agents": { "mine": { "command": "my-agent", "args": ["--acp"] } } }`,
 * and `claude`, for the installed claude command. By default ("fry") only its models and sign-in are
 * used, with Fry's prompt and tools. `{ "claude": { "tools": "lean" } }` runs Claude Code itself with its
 * core tools, "full" with all of them, and a list with those named.
 */
export type AgentsConfig = FryConfig & { agents?: Record<string, AgentConfigEntry>; claude?: { tools?: ClaudeTools } };
export type ClaudeTools = "fry" | "lean" | "full" | string[];

/** Apply `claude.tools` to the claude agent when Fry drives the claude command itself. */
export function withClaudeTools(agents: AgentSpec[], tools: ClaudeTools | undefined): AgentSpec[] {
  if (tools === undefined || tools === "fry") return agents;
  return agents.map((a) => {
    if (a.protocol !== "claude-code") return a;
    const rest = a.args.filter((x, i, all) => x !== "--tools" && all[i - 1] !== "--tools");
    const { harness: _fry, ...own } = a;
    const names = tools === "lean" ? CLAUDE_LEAN_TOOLS : tools;
    return { ...own, name: "Claude Code", args: names === "full" ? rest : ["--tools", names.join(","), ...rest] };
  });
}

export interface AgentHostOptions {
  env?: NodeJS.ProcessEnv;
  version?: string;
}

/**
 * The host sessions use for `agent/<id>` models. Discovery runs again at most every few
 * seconds, so an agent installed while Fry runs shows up without a restart.
 */
export function createAgentHost(config: AgentsConfig, dataDir: string, opts: AgentHostOptions = {}): AgentBackendHost {
  let cached: { at: number; agents: AgentSpec[] } | undefined;
  const agents = (): AgentSpec[] => {
    // They talk to their own servers.
    if (isOffline()) return [];
    const now = Date.now();
    if (!cached || now - cached.at > 5000) cached = { at: now, agents: withClaudeTools(discoverAgents({ config: config.agents, dataDir, ...(opts.env ? { env: opts.env } : {}) }), config.claude?.tools) };
    return cached.agents;
  };
  const host = createAcpHost({ agents, version: opts.version ?? FRY_VERSION });
  return {
    ...host,
    refresh: () => {
      cached = undefined;
    },
  };
}

export interface Style {
  fg(color: "success" | "faint" | "muted" | "accent" | "warning", text: string): string;
  bold(text: string): string;
}

const PLAIN: Style = { fg: (_c, t) => t, bold: (t) => t };

export interface AgentsCommandContext {
  config: AgentsConfig;
  dataDir: string;
  print: (line: string) => void;
  style?: Style;
  env?: NodeJS.ProcessEnv;
  /** For tests: the registry download. */
  fetch?: typeof fetch;
  /** For tests: runs a setup command with the terminal; by default spawned with inherited stdio. */
  run?: (command: string[]) => Promise<number>;
  /** For tests: how packages are installed. */
  installPlan?: (packages: string[]) => InstallPlan;
}

function runInherited(command: string[]): Promise<number> {
  return new Promise((resolve) => {
    const { file, args, ...how } = launchable(command[0]!, command.slice(1));
    const child = spawn(file, args, { ...how, stdio: "inherit" });
    child.once("error", () => resolve(127));
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

/**
 * `fry agents install <id>` and `fry agents login <id>`: the same setup /agents offers, from
 * the shell. The command is printed before it runs; the agent's own login talks to the user.
 */
async function setupCommand(action: string, id: string | undefined, ctx: AgentsCommandContext): Promise<number> {
  const t = ctx.style ?? PLAIN;
  const usage = "Usage: fry agents install <id> | fry agents login <id>";
  if (!id) {
    ctx.print(usage);
    return 2;
  }
  const recipe = agentRecipe(id);
  if (!recipe) {
    ctx.print(`Fry has no setup steps for "${id}". Known agents: ${Object.keys(AGENT_RECIPES).join(", ")}.`);
    return 2;
  }
  const run = ctx.run ?? runInherited;
  if (action === "install") {
    if (!recipe.packages) {
      ctx.print(`${id} has no package Fry can install.${recipe.installUrl ? ` How to install it: ${recipe.installUrl}` : ""}`);
      return 1;
    }
    const plan = (ctx.installPlan ?? installPlan)(recipe.packages);
    for (const note of plan.notes) ctx.print(t.fg("muted", note));
    ctx.print(t.fg("faint", `$ ${shellText(plan.command)}`));
    const code = await run(plan.command);
    if (code !== 0) return code;
    ctx.print(t.fg("success", `Installed. ${recipe.setup ? `Next: fry agents login ${id}` : `Use it with --model agent/${id}.`}`));
    return 0;
  }
  if (!recipe.setup) {
    ctx.print(`${id} needs no sign-in step from Fry. Use it with --model agent/${id}.`);
    return 0;
  }
  ctx.print(t.fg("muted", `${recipe.setup.label}.${recipe.setup.note ? ` ${recipe.setup.note}` : ""}`));
  ctx.print(t.fg("faint", `$ ${shellText(recipe.setup.command)}`));
  const code = await run(recipe.setup.command);
  if (code === 0) ctx.print(t.fg("success", `Done. Use it with --model agent/${id}, or pick it in /model.`));
  return code;
}

/** The note `/agents` and `fry agents` end with (Phase 4 §12). */
export const AGENTS_SAFETY_NOTE =
  "Agents run with your rights, outside Fry's sandbox. Fry sees what they ask it: permission requests and file reads and writes through Fry (checked by your rules, undone by /rewind). Changes an agent makes on its own are outside Fry's control.";

/**
 * Print agents Fry can use: ready first, then installable ones with the command to install
 * them. Registry-only agents that are not installed are counted, and listed with `--all`.
 * `--refresh` downloads the ACP registry first. Returns the exit code.
 */
export async function agentsCommand(args: readonly string[], ctx: AgentsCommandContext): Promise<number> {
  const t = ctx.style ?? PLAIN;
  const { print } = ctx;
  if (args[0] === "install" || args[0] === "login" || args[0] === "setup") return setupCommand(args[0] === "setup" ? "login" : args[0], args[1], ctx);
  const all = args.includes("--all") || args.includes("-a");
  const unknown = args.filter((a) => a !== "--all" && a !== "-a" && a !== "--refresh");
  if (unknown.length > 0) {
    print(`Unknown option ${unknown[0]}. Usage: fry agents [--all] [--refresh] | fry agents install <id> | fry agents login <id>`);
    return 2;
  }
  if (args.includes("--refresh")) {
    try {
      const registry = await refreshRegistry(ctx.dataDir, ctx.fetch ?? globalThis.fetch);
      print(`Downloaded the ACP registry (${registry.agents.length} agents). Nothing was installed.`);
      print("");
    } catch (error) {
      print(t.fg("warning", `Could not download the ACP registry: ${error instanceof Error ? error.message : String(error)}`));
      return 1;
    }
  }

  const agents = discoverAgents({ config: ctx.config.agents, dataDir: ctx.dataDir, ...(ctx.env ? { env: ctx.env } : {}) });
  const shown = all ? agents : agents.filter((a) => a.status === "ready" || a.source !== "registry");
  const width = Math.max(...shown.map((a) => a.id.length), 8);
  const ready = shown.filter((a) => a.status === "ready");
  const rest = shown.filter((a) => a.status !== "ready");

  print(t.bold("Ready"));
  if (ready.length === 0) print(t.fg("muted", "  None yet. Install one below, then use it with --model agent/<id> or /model agent/<id>."));
  for (const a of ready) {
    print(`  ${t.fg("success", "✓")} ${a.id.padEnd(width)}  ${a.name}  ${t.fg("muted", [a.command, ...a.args].join(" "))}  ${t.fg("accent", `agent/${a.id}`)}`);
  }
  if (rest.length > 0) {
    print("");
    print(t.bold("Not installed"));
    for (const a of rest) {
      const how =
        a.status === "unavailable"
          ? "not available on this platform"
          : agentRecipe(a.id)?.packages
            ? `fry agents install ${a.id}  (or /agents in the app)`
            : (a.installHint ?? `put \`${a.command}\` on your PATH`);
      print(`  ${t.fg("faint", "·")} ${a.id.padEnd(width)}  ${a.name}  ${t.fg("muted", how)}`);
    }
  }
  const hidden = agents.length - shown.length;
  print("");
  if (ready.some((a) => agentRecipe(a.id)?.setup)) print(t.fg("muted", "Sign an agent in with `fry agents login <id>`, or from /agents in the app."));
  const registry = loadRegistry(ctx.dataDir);
  const age = registryAge(ctx.dataDir);
  if (registry) {
    print(t.fg("muted", `ACP registry: ${registry.agents.length} agents, downloaded ${age ? age.toISOString().slice(0, 10) : "earlier"}.${hidden > 0 ? ` ${hidden} more not installed; --all lists them.` : ""} --refresh updates it.`));
  } else {
    print(t.fg("muted", "ACP registry not downloaded: `fry agents --refresh` fetches the list of known agents (nothing is installed)."));
  }
  print(t.fg("muted", AGENTS_SAFETY_NOTE));
  return 0;
}
