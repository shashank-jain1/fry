import type { PermissionMode } from "../permissions.js";

/**
 * Shared types for Phase 3 extensions. Each loader (skills, commands, agents, hooks, MCP)
 * produces these; the session and the UIs consume them. See docs/phases/phase-3-extensibility.md.
 */

/** Where a definition was found. */
export interface ExtensionSource {
  /** "project" folders are inside the workspace; "user" folders are in the home directory. */
  scope: "project" | "user" | "builtin";
  /** Which convention the folder follows. */
  origin: "fry" | "claude" | "agents" | "builtin";
  /** Absolute path of the defining file ("" for built-ins). */
  file: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  /** Absolute folder holding SKILL.md; relative references in the skill resolve against it. */
  dir: string;
  /** The instructions of a skill that comes with Fry and has no folder. */
  body?: string;
  /** Advisory; shown to the user, never used to widen permissions. */
  allowedTools?: string[];
  source: ExtensionSource;
}

export interface CommandInfo {
  /** As typed after the slash, e.g. "review" or "git:pr". */
  name: string;
  description?: string;
  argumentHint?: string;
  /** Model reference to use for this one turn. */
  model?: string;
  /** The template, before substitution. */
  body: string;
  source: ExtensionSource;
}

export interface AgentDefinition {
  name: string;
  /** One line for the task tool's description: what it does and when to use it. */
  description: string;
  /** Appended to the system prompt under "# Agent instructions". */
  prompt: string;
  /** Tool names the agent may use; all of the parent's (minus task) when absent. */
  tools?: string[];
  /** Model reference, e.g. "haiku" or "anthropic/claude-haiku-4-5"; the parent's when absent. */
  model?: string;
  /** Never wider than the parent's mode. */
  mode?: PermissionMode;
  source: ExtensionSource;
}

/** A definition that lost a name clash, for /extensions. */
export interface ShadowedDefinition {
  kind: "skill" | "command" | "agent";
  name: string;
  file: string;
  shadowedBy: string;
}

// ── hooks ────────────────────────────────────────────────────────

export type HookEventName =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "Stop"
  | "SubagentStop"
  | "SessionStart"
  | "SessionEnd"
  | "PreCompact"
  | "Notification";

/**
 * What the session tells a hook runner. Tool names and arguments are Fry's; the runner maps
 * them to Claude Code's names (Bash, Read, file_path, …) before calling hook commands.
 */
export interface HookPayload {
  sessionId: string;
  cwd: string;
  mode: PermissionMode;
  tool?: {
    name: string;
    args: Record<string, unknown>;
    /** PostToolUse only. */
    result?: { content: string; isError: boolean; details?: Record<string, unknown> };
  };
  /** UserPromptSubmit. */
  prompt?: string;
  /** SessionStart: "startup" | "resume"; PreCompact: "manual" | "auto". Used as the matcher. */
  source?: string;
  /** Stop and SubagentStop: true when this turn already continued because of a Stop hook. */
  stopActive?: boolean;
  /** Notification. */
  message?: string;
}

/** The combined answer of every hook that matched one event. */
export interface HookOutcome {
  /** PreToolUse: the strictest permission answer of all hooks (deny > ask > allow). */
  decision?: "allow" | "deny" | "ask";
  /** Why: shown to the model for deny, to the user for ask. */
  reason?: string;
  /**
   * A blocking answer (exit code 2, or decision "block"): for PostToolUse and Stop it is fed to
   * the model; for UserPromptSubmit the prompt is dropped and this is shown to the user.
   */
  block?: string;
  /** Text to add to the conversation (stdout of UserPromptSubmit and SessionStart, additionalContext). */
  context?: string;
  /** `continue: false`: stop the turn, with this reason for the user. */
  stop?: string;
  /** Warnings and systemMessage texts for the user. Never sent to the model. */
  messages: string[];
}

export interface HookRunner {
  /** True when no hooks are configured for this event, so callers can skip building payloads. */
  has(event: HookEventName): boolean;
  run(event: HookEventName, payload: HookPayload, signal?: AbortSignal): Promise<HookOutcome>;
}

export const NO_HOOKS: HookRunner = {
  has: () => false,
  run: async () => ({ messages: [] }),
};
