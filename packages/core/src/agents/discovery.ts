/**
 * Which ACP agents Fry can use (Phase 4 §5.2): agents built into Fry, entries from the
 * cached ACP registry, and the user's config, merged by id. Fry never downloads or installs
 * an agent; anything not on PATH is shown with a command for the user to run.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join, posix } from "node:path";
import type { AgentSpec } from "./types.js";

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
export const REGISTRY_FILE = "acp-registry.json";

export interface KnownAgent {
  id: string;
  name: string;
  command: string;
  args: string[];
  description?: string;
  installHint?: string;
  /** The agent's own CLI, to log in with. */
  loginCommand?: string;
  /** Registry ids that describe this agent. */
  registryIds: string[];
}

/** Agents Fry knows how to start in ACP mode. */
export const KNOWN_AGENTS: readonly KnownAgent[] = [
  {
    id: "claude",
    name: "Claude Agent",
    command: "claude-agent-acp",
    args: [],
    description: "Your installed claude (Claude Code), signed in with your own account",
    installHint: "npm i -g @anthropic-ai/claude-code",
    loginCommand: "claude",
    registryIds: ["claude-acp", "claude-code-acp", "claude"],
  },
  {
    id: "codex",
    name: "Codex",
    command: "codex-acp",
    args: [],
    installHint: "npm i -g @agentclientprotocol/codex-acp",
    loginCommand: "codex",
    registryIds: ["codex-acp", "codex"],
  },
  { id: "gemini", name: "Gemini CLI", command: "gemini", args: ["--acp"], installHint: "npm i -g @google/gemini-cli", loginCommand: "gemini", registryIds: ["gemini", "gemini-cli"] },
  { id: "copilot", name: "GitHub Copilot", command: "copilot", args: ["--acp"], installHint: "npm i -g @github/copilot", loginCommand: "copilot", registryIds: ["github-copilot-cli", "copilot"] },
  { id: "opencode", name: "opencode", command: "opencode", args: ["acp"], installHint: "npm i -g opencode-ai", loginCommand: "opencode auth login", registryIds: ["opencode"] },
  { id: "hermes", name: "Hermes", command: "hermes", args: ["acp"], loginCommand: "hermes", registryIds: ["hermes", "hermes-agent"] },
  { id: "goose", name: "goose", command: "goose", args: ["acp"], loginCommand: "goose configure", registryIds: ["goose"] },
  { id: "qwen", name: "Qwen Code", command: "qwen", args: ["--acp"], installHint: "npm i -g @qwen-code/qwen-code", loginCommand: "qwen", registryIds: ["qwen-code", "qwen"] },
];

/** An agent added or overridden in config: `"agents": { "mine": { "command": "my-agent", "args": ["--acp"] } }`. */
export interface AgentConfigEntry {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  name?: string;
  description?: string;
}

// ── registry ───────────────────────────────────────────────────

export interface RegistryAgent {
  id: string;
  name?: string;
  version?: string;
  description?: string;
  license?: string;
  distribution?: {
    binary?: Record<string, { archive?: string; cmd?: string; args?: string[] }>;
    npx?: { package: string; args?: string[] };
    uvx?: { package: string; args?: string[] };
  };
}

export interface Registry {
  version?: string;
  agents: RegistryAgent[];
}

/** The cached registry, or undefined when it was never downloaded or cannot be read. */
export function loadRegistry(dataDir: string): Registry | undefined {
  const path = join(dataDir, REGISTRY_FILE);
  if (!existsSync(path)) return undefined;
  try {
    return parseRegistry(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return undefined;
  }
}

/** When the cached registry was downloaded, if it was. */
export function registryAge(dataDir: string): Date | undefined {
  try {
    return statSync(join(dataDir, REGISTRY_FILE)).mtime;
  } catch {
    return undefined;
  }
}

function parseRegistry(value: unknown): Registry {
  if (!value || typeof value !== "object" || !Array.isArray((value as Registry).agents)) throw new Error("The registry has no agents list.");
  const agents = (value as Registry).agents.filter((a): a is RegistryAgent => !!a && typeof a === "object" && typeof a.id === "string" && /^[\w.-]+$/.test(a.id));
  const version = (value as Registry).version;
  return { ...(typeof version === "string" ? { version } : {}), agents };
}

/**
 * Download the ACP registry into the data folder. Only on request (`fry agents --refresh`);
 * never automatic. Nothing in it is run or installed.
 */
export async function refreshRegistry(dataDir: string, fetchImpl: typeof fetch = fetch): Promise<Registry> {
  const response = await fetchImpl(REGISTRY_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Could not download the ACP registry: HTTP ${response.status}`);
  const text = await response.text();
  const registry = parseRegistry(JSON.parse(text));
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, REGISTRY_FILE);
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
  return registry;
}

/** The registry's name for this machine, e.g. `linux-x86_64`, `darwin-aarch64`. */
export function registryPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch;
  return `${os}-${cpu}`;
}

// ── PATH ───────────────────────────────────────────────────────

/** The full path of a command found on PATH (or the path itself when it has a folder part), if executable. */
export function findOnPath(command: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!command) return undefined;
  // Windows runs files by their ending. npm puts a shell script without one beside each `.cmd`.
  const endings = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const exts = platform !== "win32" || endings.some((e) => command.toLowerCase().endsWith(e.toLowerCase())) ? [""] : endings;
  const executable = (p: string): boolean => {
    try {
      if (!statSync(p).isFile()) return false;
      if (platform !== "win32") accessSync(p, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes("/") || (platform === "win32" && command.includes("\\")) || isAbsolute(command)) {
    return exts.map((e) => command + e).find(executable);
  }
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      if (executable(candidate)) return candidate;
    }
  }
  return undefined;
}

// ── merging ────────────────────────────────────────────────────

export interface DiscoverOptions {
  /** Agents from config, by id. */
  config?: Record<string, AgentConfigEntry> | undefined;
  /** Fry's data folder, where the registry is cached. */
  dataDir?: string;
  /** A registry to use instead of the cached one. */
  registry?: Registry;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
}

/** Every agent Fry knows about, merged by id: known, then registry, then config. Sorted ready first. */
export function discoverAgents(opts: DiscoverOptions = {}): AgentSpec[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const onPath = (cmd: string) => findOnPath(cmd, env, platform) !== undefined;
  const byId = new Map<string, AgentSpec>();

  for (const k of KNOWN_AGENTS) {
    // Claude: the ACP adapter when installed, else the claude command itself in headless mode.
    if (k.id === "claude" && !onPath(k.command) && onPath("claude")) {
      byId.set(k.id, {
        id: k.id,
        name: "Claude",
        command: "claude",
        // Claude's models with Fry's prompt and tools; withClaudeTools gives claude its own back.
        args: [],
        protocol: "claude-code",
        harness: "fry",
        source: "known",
        status: "ready",
        ...(k.description ? { description: k.description } : {}),
        ...(k.installHint ? { installHint: k.installHint } : {}),
      });
      continue;
    }
    byId.set(k.id, {
      id: k.id,
      name: k.name,
      command: k.command,
      args: [...k.args],
      source: "known",
      status: onPath(k.command) ? "ready" : "installable",
      ...(k.description ? { description: k.description } : {}),
      ...(k.installHint ? { installHint: k.installHint } : { installHint: `Install ${k.name} so that \`${k.command}\` is on your PATH` }),
    });
  }

  const registry = opts.registry ?? (opts.dataDir ? loadRegistry(opts.dataDir) : undefined);
  const plat = registryPlatform(platform, opts.arch ?? process.arch);
  for (const entry of registry?.agents ?? []) {
    const known = KNOWN_AGENTS.find((k) => k.registryIds.includes(entry.id) || k.id === entry.id);
    const meta = {
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.license ? { license: entry.license } : {}),
    };
    if (known) {
      const spec = byId.get(known.id)!;
      const hint = spec.status === "ready" ? spec.installHint : (known.installHint ?? registryHint(entry, plat) ?? spec.installHint);
      byId.set(known.id, { ...spec, ...meta, ...(hint ? { installHint: hint } : {}) });
      continue;
    }
    if (byId.has(entry.id)) continue;
    byId.set(entry.id, registrySpec(entry, plat, onPath, meta));
  }

  for (const [id, c] of Object.entries(opts.config ?? {})) {
    if (!c || typeof c.command !== "string" || !c.command.trim()) continue;
    const before = byId.get(id);
    byId.set(id, {
      id,
      name: c.name ?? before?.name ?? id,
      ...(c.description ? { description: c.description } : before?.description ? { description: before.description } : {}),
      ...(before?.license ? { license: before.license } : {}),
      command: c.command,
      args: Array.isArray(c.args) ? c.args.map(String) : [],
      ...(c.env ? { env: c.env } : {}),
      source: "config",
      status: onPath(c.command) ? "ready" : "installable",
      installHint: `Check the command in your config: \`${c.command}\` is not on your PATH`,
    });
  }

  const rank = { ready: 0, installable: 1, unavailable: 2 } as const;
  return [...byId.values()].sort((a, b) => rank[a.status] - rank[b.status] || a.id.localeCompare(b.id));
}

function registrySpec(entry: RegistryAgent, plat: string, onPath: (cmd: string) => boolean, meta: { description?: string; license?: string }): AgentSpec {
  const dist = entry.distribution ?? {};
  const base = { id: entry.id, name: entry.name ?? entry.id, source: "registry" as const, ...meta };
  const binary = dist.binary?.[plat];
  // Each kind of distribution suggests a command name; the first one found on PATH wins.
  const candidates: { command: string; args: string[]; hint?: string }[] = [];
  if (binary?.cmd) candidates.push({ command: posix.basename(binary.cmd.replace(/\\/g, "/")).replace(/\.exe$/i, ""), args: binary.args ?? [], ...(binary.archive ? { hint: `Download ${binary.archive} and put ${posix.basename(binary.cmd)} on your PATH` } : {}) });
  if (dist.npx?.package) candidates.push({ command: packageBin(dist.npx.package), args: dist.npx.args ?? [], hint: `npm i -g ${dist.npx.package}` });
  if (dist.uvx?.package) candidates.push({ command: packageBin(dist.uvx.package), args: dist.uvx.args ?? [], hint: `uv tool install ${dist.uvx.package}` });
  const ready = candidates.find((c) => onPath(c.command));
  if (ready) return { ...base, command: ready.command, args: ready.args, status: "ready", ...(ready.hint ? { installHint: ready.hint } : {}) };
  const first = candidates[0];
  if (!first) return { ...base, command: entry.id, args: [], status: "unavailable" };
  const hint = registryHint(entry, plat);
  return { ...base, command: first.command, args: first.args, status: "installable", ...(hint ? { installHint: hint } : {}) };
}

/** An install command for the user to run, preferring npm, then uv, then a download. */
function registryHint(entry: RegistryAgent, plat: string): string | undefined {
  const dist = entry.distribution ?? {};
  if (dist.npx?.package) return `npm i -g ${dist.npx.package}`;
  if (dist.uvx?.package) return `uv tool install ${dist.uvx.package}`;
  const binary = dist.binary?.[plat];
  if (binary?.archive) return `Download ${binary.archive}${binary.cmd ? ` and put ${posix.basename(binary.cmd)} on your PATH` : ""}`;
  return undefined;
}

/** A package's likely command: `@scope/name@1.2` → `name`. */
function packageBin(pkg: string): string {
  const noVersion = pkg.replace(/(?!^)@[^/]*$/, "").replace(/==.*$/, "");
  return noVersion.split("/").at(-1) ?? noVersion;
}

/** The known agent with this id, if Fry ships one. */
export function knownAgent(id: string): KnownAgent | undefined {
  return KNOWN_AGENTS.find((k) => k.id === id);
}
