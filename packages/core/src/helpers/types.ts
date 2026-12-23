import type { AgentDefinition } from "../extensions/types.js";
import type { Usage } from "../provider.js";
import type { CopyChange } from "./copy.js";

/** `"helpers"` in the user's config (Phase 14). */
export interface HelperSettings {
  /** The model may go on while helpers work, and helpers that edit get a copy of the project each. */
  background?: boolean;
  /** How many work at once. Default 4. */
  atOnce?: number;
  /** How many of those may run on an agent backend, which shares your plan's limits. Default 2. */
  agentsAtOnce?: number;
  /** The share of the money left that one helper may spend, 0 to 1. Default a quarter. */
  share?: number;
  /** "none": helpers that edit share your folder, one at a time. */
  isolation?: "copy" | "none";
  /** Models by helper, e.g. `{ "explore": "gemini-flash" }`. */
  models?: Record<string, string>;
  /** Minutes without a sign of life before a helper counts as stuck. Default 5. */
  stuckAfter?: number;
}

/**
 * - waiting: for a free place, or for another helper that owns the same files
 * - unfinished: Fry was closed while it worked
 * - done, partly, failed, stopped: how it ended
 */
export type HelperStatus = "waiting" | "running" | "checking" | "done" | "partly" | "failed" | "stopped" | "unfinished";

export type HelperEndStatus = Extract<HelperStatus, "done" | "partly" | "failed" | "stopped">;

/** A check of a helper's work, from Fry's record. `passed` is absent when it could not run, or nobody knows how it ended. */
export interface HelperEvidence {
  command: string;
  passed?: boolean;
  /** It failed before the helper changed anything, too. */
  before?: boolean;
  /** The last lines, when it failed. */
  tail?: string;
}

/** What comes back. `report` is what the helper says; the rest is what Fry saw. */
export interface HelperEnd {
  status: HelperEndStatus;
  report: string;
  /** Why it did not finish, or why its work is not in the user's folder. */
  why?: string;
  changes?: CopyChange[];
  /** The work is in the user's folder. */
  inFolder?: boolean;
  /** Where work that is not in the folder can be found. */
  kept?: { branch: string; base: string };
  /** Files it changed beyond what it was given. */
  beyond?: string[];
  evidence?: HelperEvidence[];
  /** The folder changed after the checks ran. */
  newer?: boolean;
  /** What it had left on its list. */
  open?: string[];
}

export interface HelperRequest {
  /** "explore", "general" or the name of a custom agent. */
  agent: string;
  description: string;
  prompt: string;
  fork: boolean;
  /** Files or folders it may change. */
  owns?: string[];
  /** How to know that it is done. */
  done?: string;
  /** Whoever asked waits for the end. */
  wait: boolean;
  /** A definition of Fry's own, such as the reviewer. */
  own?: AgentDefinition;
}

/** A helper as shown to the user. */
export interface HelperView {
  id: string;
  agent: string;
  description: string;
  status: HelperStatus;
  /** The session with its whole conversation, once it has begun. */
  childId?: string;
  model?: string;
  /** It works in a copy of the project. */
  ownCopy?: boolean;
  startedAt: number;
  endedAt?: number;
  /** USD so far. */
  cost: number;
  /** The tool it uses now. */
  doing?: string;
  /** It waits for this answer from the user. */
  asking?: string;
  /** Why it has not begun. */
  waitingFor?: string;
  stuck?: boolean;
  end?: HelperEnd;
}

/** One round of a helper's work, as it comes back to whoever waits for it. */
export interface HelperRound {
  end: HelperEnd;
  childId: string;
  steps: number;
  usage: Usage;
}
