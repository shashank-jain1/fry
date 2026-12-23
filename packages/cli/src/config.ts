import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NotifyConfig } from "./notify.js";
import type { GatewayConfig } from "./gateway/core.js";
import type { BudgetLimits, ContextSettings, Effort, ExecConfig, FallbackChains, HelperSettings, PermissionMode, PermissionRules, QualitySettings, RoleTable, SandboxConfig } from "@fry/core";
import type { CustomProviderConfig } from "@fry/providers";
import type { LiveConfig } from "@fry/live";
import { goOffline, isOffline, offlineConfig } from "./offline.js";
import type { AssistantConfig } from "./assistant/assistant.js";

export interface FryConfig {
  /** Default model, as "provider/model" or an alias such as "sonnet". */
  model?: string;
  effort?: Effort;
  /** Prompt-cache retention: "short" (about 5 minutes) or "long" (about an hour, where supported). */
  cacheRetention?: "short" | "long" | "none";
  /** Permission mode to start in. */
  mode?: PermissionMode;
  permissions?: PermissionRules;
  /** How freely the model may ask you things: "normal", "few" (one round in a turn), or "never". */
  questions?: "normal" | "few" | "never";
  /** What Fry does so that work is right and proven, e.g. `{ "sendBack": true }` (Phase 12). */
  quality?: QualitySettings | string;
  /** Model calls allowed in one turn. */
  maxSteps?: number;
  /** A cheap model for session titles (and summaries, with context.summaryModel "small"). */
  smallModel?: string;
  /** Context thresholds, as shares of the usable window. */
  context?: Partial<ContextSettings>;
  /** Per-session spending limits. */
  budget?: BudgetLimits;
  /** Workspace snapshots for /undo and /rewind; on unless false. */
  checkpoints?: boolean;
  /**
   * OS sandbox for shell commands (Linux, bubblewrap). On by default where it works; set
   * `enabled: true` to refuse commands when it cannot start, or `enabled: false` to turn it off.
   */
  sandbox?: SandboxConfig;
  /** Your own SearXNG for web searches, e.g. `{ "searxng": "http://localhost:8080" }`; a Brave key is set with `fry auth set brave`. User config only. */
  search?: { searxng?: string };
  /** Use the whole terminal (default); false draws inline below the prompt, like --inline. */
  fullscreen?: boolean;
  /** Desktop notifications for long turns and approvals; false turns them off. */
  notify?: false | NotifyConfig;
  /** Custom endpoints: OpenAI- or Anthropic-compatible APIs, used as `<id>/<model>` (Phase 4 §2.2). */
  providers?: Record<string, CustomProviderConfig>;
  /** Look for a local Ollama at start-up and in `fry models`; on unless false. */
  ollama?: boolean;
  /** Models to try when a model fails before answering; `"*"` applies to any model without its own chain. */
  fallback?: FallbackChains;
  /** Commands manager mode runs to verify a task (from a trusted project's .fry/settings.json). */
  checks?: string[];
  /** Role → model: planner, editor, reviewer, summariser, guardian, oracle. A project may set its own. */
  roles?: RoleTable;
  /** Your own short names for models, e.g. `"fast": "groq/openai/gpt-oss-120b"`. */
  aliases?: Record<string, string>;
  /** Chat, scheduled jobs and webhooks (Phase 5 §5–8). */
  gateway?: GatewayConfig;
  /** Colour theme: fry, fry-light, contrast, plain, or one in `<configDir>/themes/<name>.json` (Phase 6 §5.1). */
  theme?: string;
  /** A command whose first line of output is drawn below or instead of the status line (Phase 6 §5.3). User config only. */
  statusLine?: { command: string; position?: "below" | "replace" };
  /** Path to the key bindings file; `<configDir>/keybindings.json` when unset (Phase 6 §5.2). */
  keybindings?: string;
  /** Where shell commands run: local (default), docker or ssh (Phase 6 §4). Never taken from a project's settings. */
  exec?: ExecConfig;
  /** false: do not note, on this computer, what you change in Fry's code (for /taste). */
  taste?: boolean;
  /** Nothing leaves this computer (Phase 16 §3); the same as --offline. User config only. */
  offline?: boolean;
  /** Look for a newer Fry at most once a day and say so; off unless true (Phase 6 §6.3). */
  updates?: { check?: boolean };
  /** Hey Fry, the voice assistant (Phase 10 §10). User config only. */
  assistant?: AssistantConfig;
  /** Helpers that work at the same time, each in its own copy of the project (Phase 14). User config only. */
  helpers?: HelperSettings;
  /** Fry Live: default apps, more blackout rules, the action limit (Phase 8). User config only. */
  live?: LiveConfig;
}

/** Read ~/.config/fry/config.json. A missing file is an empty config; a broken one is an error. */
export function loadConfig(configDir: string): FryConfig {
  const config: FryConfig = readJson(join(configDir, "config.json")) ?? {};
  if (config.offline === true) goOffline();
  return isOffline() ? offlineConfig(config) : config;
}

/**
 * Merge the project's `.fry/settings.json` into the user config. In a folder the user has
 * not trusted (`fry trust`), a project file may only tighten permissions: its deny and ask
 * rules apply, its allow rules and mode are ignored, so a cloned repository cannot grant
 * itself access. In a trusted folder all of it applies.
 */
export function withProjectSettings(config: FryConfig, cwd: string, trusted = false): { config: FryConfig; ignored: string[] } {
  const project = readJson(join(cwd, ".fry", "settings.json"));
  if (!project) return { config, ignored: [] };
  const ignored: string[] = [];
  if (!trusted) {
    if (project.permissions?.allow?.length) ignored.push(`${project.permissions.allow.length} allow rule(s)`);
    if (project.mode) ignored.push(`mode "${project.mode}"`);
    if (Array.isArray(project.checks) && project.checks.length > 0) ignored.push(`${project.checks.length} check command(s)`);
  }
  if (!trusted && project.quality !== undefined) ignored.push("quality");
  // An agent backend is a program run with the user's rights: only a trusted folder may pick one.
  const projectModel = typeof project.model === "string" && project.model.trim() && (trusted || !namesAgentBackend(project.model, config.aliases)) ? project.model.trim() : undefined;
  if (!projectModel && typeof project.model === "string") ignored.push(`model "${project.model}"`);
  const roles = projectRoles(config.roles, project.roles, trusted, ignored, config.aliases);
  const permissions: PermissionRules = {
    allow: [...(config.permissions?.allow ?? []), ...(trusted ? (project.permissions?.allow ?? []) : [])],
    ask: [...(config.permissions?.ask ?? []), ...(project.permissions?.ask ?? [])],
    deny: [...(config.permissions?.deny ?? []), ...(project.permissions?.deny ?? [])],
    ...(config.permissions?.commands ? { commands: config.permissions.commands } : {}),
  };
  return {
    config: {
      ...config,
      ...(projectModel && !config.model ? { model: projectModel } : {}),
      ...(trusted && Array.isArray(project.checks) ? { checks: project.checks.filter((c: unknown): c is string => typeof c === "string") } : {}),
      ...(trusted && project.mode && !config.mode ? { mode: project.mode } : {}),
      ...(roles ? { roles } : {}),
      ...(trusted && project.quality !== undefined ? { quality: project.quality } : {}),
      permissions,
    },
    ignored,
  };
}

/**
 * A project's roles override the user's, role by role. Roles name models only, so no trust is
 * needed, except for agent backends: those run another program with the user's rights, so an
 * untrusted folder cannot route work to one.
 */
function projectRoles(user: RoleTable | undefined, project: RoleTable | undefined, trusted: boolean, ignored: string[], aliases?: Record<string, string>): RoleTable | undefined {
  if (!project || typeof project !== "object") return user;
  const merged: RoleTable = { ...user };
  for (const [role, ref] of Object.entries(project) as [keyof RoleTable, unknown][]) {
    if (typeof ref !== "string" || !ref.trim()) continue;
    // The guardian judges the project's own actions in auto mode, so the project cannot pick it.
    if (!trusted && (namesAgentBackend(ref, aliases) || role === "guardian")) {
      ignored.push(`role ${role} → ${ref}`);
      continue;
    }
    merged[role] = ref.trim();
  }
  return merged;
}

/** True when a model reference names an agent backend, directly or through one of the user's aliases. */
export function namesAgentBackend(ref: string, aliases?: Record<string, string>): boolean {
  const trimmed = ref.trim();
  const expanded = aliases?.[trimmed.toLowerCase()] ?? aliases?.[trimmed] ?? trimmed;
  return /^(agent\/|acp:)/i.test(trimmed) || /^(agent\/|acp:)/i.test(expanded.trim());
}

function readJson(path: string): FryConfig | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FryConfig;
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Change top-level fields of the user's config.json, keeping everything else. Used by the
 * first-run picker and /theme. Refuses to touch a file that does not parse, rather than lose it.
 */
export function updateUserConfig(configDir: string, patch: Partial<FryConfig>): string {
  const file = join(configDir, "config.json");
  let current: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`${file} does not parse (${error instanceof Error ? error.message : String(error)}), so Fry did not change it.`);
    }
  }
  mkdirSync(configDir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}
