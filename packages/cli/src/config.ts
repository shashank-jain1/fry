import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NotifyConfig } from "./notify.js";
import type { BudgetLimits, ContextSettings, Effort, PermissionMode, PermissionRules, SandboxConfig } from "@fry/core";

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
  }
  const permissions: PermissionRules = {
    allow: [...(config.permissions?.allow ?? []), ...(trusted ? (project.permissions?.allow ?? []) : [])],
    ask: [...(config.permissions?.ask ?? []), ...(project.permissions?.ask ?? [])],
    deny: [...(config.permissions?.deny ?? []), ...(project.permissions?.deny ?? [])],
  };
  return {
    config: {
      ...config,
      ...(project.model && !config.model ? { model: project.model } : {}),
      ...(trusted && project.mode && !config.mode ? { mode: project.mode } : {}),
      permissions,
    },
    ignored,
  };
}

function readJson(path: string): FryConfig | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FryConfig;
  } catch (error) {
    throw new Error(`Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
