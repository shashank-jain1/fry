import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import {
  changedBySession,
  type AgentDefinition,
  type AnyTool,
  type CommandInfo,
  createHookRunner,
  createMcpTools,
  createSkillTool,
  type HookRunner,
  type HooksConfig,
  loadAgents,
  loadCommands,
  HABITS,
  loadSkills,
  McpManager,
  type McpServerConfig,
  mergeHooksConfigs,
  parseHooksConfig,
  parseMcpServers,
  repoMapTool,
  type ShadowedDefinition,
  type SearchService,
  type SkillInfo,
} from "@fry/core";
import type { AuthStore } from "./auth.js";
import type { FryConfig } from "./config.js";
import { isOffline } from "./offline.js";
import { McpLogins, mcpLoginsPath, McpPins } from "./mcp-logins.js";

/**
 * Everything Phase 3 adds to a session, loaded once at startup: skills, commands, custom
 * agents, hooks and MCP servers. Text extensions load anywhere; executable ones (project
 * hooks and project MCP servers) only in trusted folders.
 */
export interface LoadedExtensions {
  skills: SkillInfo[];
  commands: CommandInfo[];
  agents: AgentDefinition[];
  /** Extra tools for the session: repo_map, skill, and the MCP tools when servers exist. */
  tools: AnyTool[];
  hooks?: HookRunner;
  /** Configured hook commands, per event, for /extensions. */
  hookCounts: Record<string, number>;
  mcp?: McpManager;
  shadowed: ShadowedDefinition[];
  warnings: string[];
  /** Executable project configuration skipped because the folder is not trusted. */
  untrusted: string[];
}

export interface ExtensionOptions {
  /** Add the four habits (Phase 12 §6) as skills. */
  habits?: boolean;
  cwd: string;
  configDir: string;
  trusted: boolean;
  version: string;
  home?: string;
  /** Where MCP servers report trouble once started. */
  onNotice?: (text: string) => void;
  /** Servers supplied by whoever started Fry (an ACP client's session/new), added to the configured ones. */
  extraMcpServers?: Record<string, McpServerConfig>;
}

/** Fry's tools for the web: a browser for pages it builds, and the search service the user set up. */
export function webTools(config: FryConfig, auth: AuthStore, env: NodeJS.ProcessEnv = process.env): { page: true; search?: SearchService } {
  const url = config.search?.searxng?.trim();
  const key = env.BRAVE_API_KEY || auth.get("brave");
  const search: SearchService | undefined = url && /^https?:\/\//i.test(url) ? { kind: "searxng", url } : key ? { kind: "brave", key } : undefined;
  return { page: true, ...(search ? { search } : {}) };
}

/** Files with keys and settings that no command may read. */
export function secretFiles(configDir: string, authPath: string): string[] {
  return [authPath, mcpLoginsPath(configDir), join(configDir, "config.json"), join(configDir, "trusted.json")];
}

export function loadExtensions(opts: ExtensionOptions): LoadedExtensions {
  const where = { cwd: opts.cwd, home: opts.home ?? homedir(), configDir: opts.configDir };
  const skills = loadSkills(where);
  // The user's own skill of the same name wins.
  if (opts.habits) skills.skills.push(...HABITS.filter((h) => !skills.skills.some((s) => s.name === h.name)));
  const commands = loadCommands(where);
  const agents = loadAgents(where);
  const warnings = [...skills.warnings, ...commands.warnings, ...agents.warnings];
  // A project's agent may not hand its work to an agent backend (another program, run with the
  // user's rights) until the folder is trusted: it runs on the session's model instead.
  if (!opts.trusted) {
    for (const agent of agents.agents) {
      if (agent.source.scope === "project" && agent.model && /^(agent\/|acp:)/i.test(agent.model.trim())) {
        warnings.push(`${agent.source.file}: ignored model "${agent.model}": a project's agent can use an agent backend only after \`fry trust\`.`);
        delete agent.model;
      }
    }
  }
  const untrusted: string[] = [];
  const root = projectRoot(opts.cwd);

  // Hooks: the user's config, then (trusted only) the project's Fry and Claude Code settings.
  const hookConfigs: HooksConfig[] = [];
  const userConfig = readJsonFile(join(opts.configDir, "config.json"), warnings);
  if (userConfig?.hooks !== undefined) hookConfigs.push(parsed(parseHooksConfig(userConfig.hooks, "config.json"), warnings));
  const projectFiles = [join(root, ".fry", "settings.json"), join(root, ".claude", "settings.json"), join(root, ".claude", "settings.local.json")];
  // A file a Fry session wrote, unchanged since, waits for `fry trust` (see ConfigWatch).
  const changed = (file: string) => opts.trusted && changedBySession(opts.configDir, file);
  for (const file of projectFiles) {
    const json = readJsonFile(file, warnings);
    if (json?.hooks === undefined) continue;
    if (!opts.trusted) untrusted.push(`hooks in ${relativeTo(root, file)}`);
    else if (changed(file)) untrusted.push(`hooks in ${relativeTo(root, file)} (changed during a Fry session; read it, then run \`fry trust\` to accept it)`);
    else hookConfigs.push(parsed(parseHooksConfig(json.hooks, file), warnings));
  }
  const hookConfig = mergeHooksConfigs(hookConfigs);
  const hookCounts = Object.fromEntries(
    Object.entries(hookConfig)
      .map(([event, matchers]) => [event, (matchers ?? []).reduce((n, m) => n + m.hooks.length, 0)] as const)
      .filter(([, n]) => n > 0),
  );
  const hooks = Object.keys(hookCounts).length > 0 ? createHookRunner({ config: hookConfig, projectDir: root }) : undefined;

  // MCP servers: the user's config, then (trusted only) .mcp.json and .fry/settings.json.
  const servers: Record<string, McpServerConfig> = {};
  if (userConfig?.mcpServers !== undefined) Object.assign(servers, parsed(parseMcpServers(userConfig.mcpServers, "config.json"), warnings, "servers"));
  for (const file of [join(root, ".mcp.json"), join(root, ".fry", "settings.json")]) {
    const json = readJsonFile(file, warnings);
    const value = file.endsWith(".mcp.json") ? json : json?.mcpServers;
    if (value === undefined) continue;
    if (!opts.trusted) untrusted.push(`MCP servers in ${relativeTo(root, file)}`);
    else if (changed(file)) untrusted.push(`MCP servers in ${relativeTo(root, file)} (changed during a Fry session; read it, then run \`fry trust\` to accept it)`);
    else Object.assign(servers, parsed(parseMcpServers(value, file), warnings, "servers"));
  }

  for (const [name, config] of Object.entries(opts.extraMcpServers ?? {})) {
    if (servers[name]) warnings.push(`MCP server "${name}" from the client has the same name as a configured one; using the configured one.`);
    else servers[name] = config;
  }

  const tools: AnyTool[] = [repoMapTool];
  if (skills.skills.length > 0) tools.push(createSkillTool(skills.skills));
  let mcp: McpManager | undefined;
  // Where a server connects to is not seen from here.
  if (isOffline()) for (const name of Object.keys(servers)) delete servers[name];
  if (Object.keys(servers).length > 0) {
    mcp = new McpManager(servers, { clientName: "fry", version: opts.version, cwd: opts.cwd, logins: new McpLogins(opts.configDir), ...(opts.onNotice ? { onNotice: opts.onNotice } : {}) });
    tools.push(...createMcpTools(mcp, new McpPins(opts.configDir)));
  }
  return {
    skills: skills.skills,
    commands: commands.commands,
    agents: agents.agents,
    tools,
    ...(hooks ? { hooks } : {}),
    hookCounts,
    ...(mcp ? { mcp } : {}),
    shadowed: [...skills.shadowed, ...commands.shadowed, ...agents.shadowed],
    warnings,
    untrusted,
  };
}

/** Plain-text report for /extensions and `fry extensions`. */
export function extensionsReport(ext: LoadedExtensions): string {
  const lines: string[] = [];
  const section = (title: string, rows: string[], empty: string) => {
    lines.push(title);
    lines.push(...(rows.length > 0 ? rows.map((r) => `  ${r}`) : [`  ${empty}`]));
    lines.push("");
  };
  section("Skills", ext.skills.map((s) => `${s.name} (${s.source.scope}, ${s.source.origin}) ${s.description.slice(0, 70)}`), "none — add folders with a SKILL.md under .fry/skills or ~/.config/fry/skills");
  section(
    "Commands",
    ext.commands.map((c) => `/${c.name}${c.source.scope === "builtin" ? " (built-in)" : ` (${c.source.scope}, ${c.source.origin})`}${c.description ? ` ${c.description.slice(0, 70)}` : ""}`),
    "none",
  );
  section(
    "Agents",
    ext.agents.map((a) => `${a.name} (${a.source.scope})${a.model ? ` model ${a.model}` : ""}${a.tools ? ` tools ${a.tools.join(",")}` : ""}`),
    "explore and general only — add .fry/agents/<name>.md",
  );
  section("Hooks", Object.entries(ext.hookCounts).map(([event, n]) => `${event}: ${n}`), "none");
  section(
    "MCP servers",
    (ext.mcp?.status() ?? []).map((s) => `${s.name}: ${s.state}${s.tools !== undefined ? `, ${s.tools} tools` : ""}${s.error ? ` (${s.error})` : ""}`),
    "none — add mcpServers to ~/.config/fry/config.json or a .mcp.json",
  );
  if (ext.untrusted.length > 0) section("Skipped (folder not trusted; run `fry trust`)", ext.untrusted, "");
  if (ext.shadowed.length > 0) section("Shadowed by a definition with the same name", ext.shadowed.map((s) => `${s.kind} ${s.name}: ${s.file} (using ${s.shadowedBy})`), "");
  if (ext.warnings.length > 0) section("Warnings", ext.warnings, "");
  return lines.join("\n").trimEnd();
}

/** The nearest folder up from cwd that holds .git, else cwd. */
export function projectRoot(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return cwd;
  }
}

function readJsonFile(path: string, warnings: string[]): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch (error) {
    warnings.push(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function parsed<T extends { warnings: string[] }, K extends keyof T = "config" & keyof T>(result: T, warnings: string[], key: K = "config" as K): T[K] {
  warnings.push(...result.warnings);
  return result[key];
}

function relativeTo(root: string, file: string): string {
  return file.startsWith(root + sep) ? file.slice(root.length + 1) : file;
}
