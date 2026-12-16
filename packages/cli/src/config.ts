import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NotifyConfig } from "./notify.js";
import type { GatewayConfig } from "./gateway/core.js";
import type { BudgetLimits, ContextSettings, Effort, FallbackChains, PermissionMode, PermissionRules, RoleTable, SandboxConfig } from "@fry/core";
import type { CustomProviderConfig } from "@fry/providers";

export interface FryConfig {
  /** Default model, as "provider/model" or an alias such as "sonnet". */
  model?: string;
  effort?: Effort;
  /** Prompt-cache retention: "short" (about 5 minutes) or "long" (about an hour, where supported). */
  cacheRetention?: "short" | "long" | "none";
  /** Permission mode to start in. */
  mode?: PermissionMode;
  permissions?: PermissionRules;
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
  /** Role → model: planner, editor, reviewer, summariser, guardian, oracle. A project may set its own. */
  /** Commands manager mode runs to verify a task (from a trusted project's .fry/settings.json). */
  checks?: string[];
  roles?: RoleTable;
  /** Your own short names for models, e.g. `"fast": "groq/openai/gpt-oss-120b"`. */
  aliases?: Record<string, string>;
  /** Chat, scheduled jobs and webhooks (Phase 5 §5–8). */
  gateway?: GatewayConfig;
}

/** Read ~/.config/fry/config.json. A missing file is an empty config; a broken one is an error. */
export function loadConfig(configDir: string): FryConfig {
  return readJson(join(configDir, "config.json")) ?? {};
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
  // An agent backend is a program run with the user's rights: only a trusted folder may pick one.
  const projectModel = typeof project.model === "string" && (trusted || !/^(agent\/|acp:)/.test(project.model)) ? project.model : undefined;
  if (!projectModel && typeof project.model === "string") ignored.push(`model "${project.model}"`);
  const roles = projectRoles(config.roles, project.roles, trusted, ignored);
  const permissions: PermissionRules = {
    allow: [...(config.permissions?.allow ?? []), ...(trusted ? (project.permissions?.allow ?? []) : [])],
    ask: [...(config.permissions?.ask ?? []), ...(project.permissions?.ask ?? [])],
    deny: [...(config.permissions?.deny ?? []), ...(project.permissions?.deny ?? [])],
  };
  return {
    config: {
      ...config,
      ...(projectModel && !config.model ? { model: projectModel } : {}),
      ...(trusted && Array.isArray(project.checks) ? { checks: project.checks.filter((c: unknown): c is string => typeof c === "string") } : {}),
      ...(trusted && project.mode && !config.mode ? { mode: project.mode } : {}),
      ...(roles ? { roles } : {}),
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
function projectRoles(user: RoleTable | undefined, project: RoleTable | undefined, trusted: boolean, ignored: string[]): RoleTable | undefined {
  if (!project || typeof project !== "object") return user;
  const merged: RoleTable = { ...user };
  for (const [role, ref] of Object.entries(project) as [keyof RoleTable, unknown][]) {
    if (typeof ref !== "string" || !ref.trim()) continue;
    if (!trusted && /^(agent\/|acp:)/.test(ref.trim())) {
      ignored.push(`role ${role} → ${ref}`);
      continue;
    }
    merged[role] = ref.trim();
  }
  return merged;
}

function readJson(path: string): FryConfig | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FryConfig;
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
