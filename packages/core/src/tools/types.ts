import type { HelperRequest, HelperRound } from "../helpers/types.js";
import type { ToolImage } from "../provider.js";
import type { Delivery, Job, JobStore } from "../schedule/jobs.js";
import type { ExecBackend } from "../exec/types.js";
import type { SearchHit } from "../log.js";
import type { MemoryStore } from "../memory/store.js";
import type { FileTracker } from "./files.js";
import type { Spill } from "./spill.js";

/**
 * How a tool is scheduled.
 * - read: runs in parallel with other reads
 * - write: admitted by path; writes to different files run together
 * - exec: a barrier; waits for everything before it and holds everything after
 * - meta: touches no files; runs at once
 */
export type ToolKind = "read" | "write" | "exec" | "meta";

/** State that lasts for a whole session and that tools share. */
export interface ToolSessionState {
  /** The session's working directory. Relative paths resolve against it. */
  readonly root: string;
  /** The shell's current directory; `cd` in one bash call carries to the next. */
  shellCwd: string;
  readonly files: FileTracker;
  readonly spill: Spill;
  /** Background shell jobs started in this session. */
  readonly jobs: Map<string, BackgroundJob>;
  /** Running commands that can go on in the background, by call id: calling one ends its wait, not the command. */
  readonly detachable: Map<string, () => void>;
  /** Added to the environment of shell commands, such as a helper's own PORT. */
  env?: Record<string, string>;
  /** The latest todo list. */
  todos: TodoItem[];
  /** Capabilities the session provides to tools that need more than files and a shell. */
  services?: ToolServices;
  /** Runs shell commands in the OS sandbox. Absent, or `active()` false, means unsandboxed. */
  sandbox?: ShellSandbox;
  /**
   * Runs shell commands in a Docker container or on a remote host instead (Phase 6 §4).
   * When set, bash uses it and never the OS sandbox: the container or the host is the boundary.
   */
  exec?: ExecBackend;
}

/** What bash needs from the session's sandbox. */
export interface ShellSandbox {
  /** True when commands should run sandboxed now (enabled, and the mode is not full). */
  active(): boolean;
  /** The sandbox's private temp folder, mounted at /tmp and at this same path inside. */
  readonly tmpDir: string;
  /** Wrap a script for spawning; throws when the sandbox cannot start. */
  /** `reach`: a socket path in `tmpDir` through which the page tool can get to its ports. */
  prepare(script: string, cwd: string, env: NodeJS.ProcessEnv, reach?: string): Promise<{ file: string; args: string[]; env: Record<string, string> }>;
  /** Hosts the proxy refused since the last call, as a note ("" when none). */
  blockedNote(): string;
}

/** Session-level capabilities for tools such as session_search and task. */
export interface ToolServices {
  searchSessions?(query: SessionSearchQuery): SessionSearchResult;
  /** Memory files (Phase 5 §2). */
  memory?: MemoryStore;
  /**
   * "ask": memory writes are judged like a command (asked in ask and auto-edit, refused in plan).
   * Used for unattended runs and chats where text the model read could otherwise plant a
   * standing instruction in every later session.
   */
  memoryWrites?: "allow" | "ask";
  /** Search every earlier session (Phase 5 §3). */
  searchAll?(query: string, limit: number): SearchHit[];
  /** Scheduled jobs (Phase 5 §7.4): the store and where new jobs deliver. `running`: a gateway is running them. */
  jobs?: {
    store: JobStore;
    /** Why a routine cannot be scheduled. Absent: routines are not available here. */
    routineProblem?(name: string, values: Record<string, string>): string | undefined;
    defaults: {
      deliver: Delivery;
      cwd: string;
      model?: string;
      createdBy: Job["createdBy"];
      /** The most a job made here may run with; a wider mode is lowered to it. */
      maxMode?: import("../permissions.js").PermissionMode;
      /** "own": list, remove, pause and resume see only jobs delivered where this session delivers. */
      scope?: "all" | "own";
    };
    running?: boolean;
  };
  /** A short transcript of one session: user and assistant messages. */
  transcript?(sessionId: string): { title: string | null; cwd: string; createdAt: number; text: string } | undefined;
  /** What the page tool may load beside this machine's own servers: hosts, any host at all, and which project files. */
  page?: { allowDomains: readonly string[]; open(): boolean; mayRead(path: string): boolean };
  /** Whether a text holds one of the secrets Fry keeps out of logs. */
  holdsSecret?(text: string): boolean;
  /** Questions to the user (Phase 11 §3). Absent when nobody can answer. */
  ask?: import("./ask-user.js").AskService;
  /** Helpers with a context of their own (Phase 14). A helper has none of its own. */
  helpers?: HelperService;
}

export interface SessionSearchQuery {
  query?: string;
  callId?: string;
  limit?: number;
}

export interface SessionSearchHit {
  sessionId: string;
  seq: number;
  kind: string;
  /** For tool results: the tool and call id. */
  tool?: string;
  callId?: string;
  text: string;
}

export interface SessionSearchResult {
  hits: SessionSearchHit[];
  /** Sessions searched, newest first. */
  sessions: string[];
  truncated: boolean;
}

export interface HelperService {
  /** Helpers that edit get a copy of the project each, so several may work at once. */
  ownCopy(agent: string): boolean;
  /** Whether this helper may change files. */
  edits(agent: string): boolean;
  /** Give a helper work. With `wait`, its end comes back; without, or when the user needs the model now, only its id. */
  run(request: HelperRequest, ctx: ToolContext): Promise<{ id: string; waitingFor?: string; round?: HelperRound }>;
  send(id: string, text: string): string;
  stop(id: string): Promise<string>;
}

export interface BackgroundJob {
  id: string;
  command: string;
  logPath: string;
  pid: number | undefined;
  exitCode: number | null | undefined;
  kill(): void;
  /** How far into the log file the model has looked, in bytes. */
  seenTo?: number;
  /** A socket that leads to the ports of a sandboxed job (see page/reach.ts). */
  reach?: string;
  /** The model was told how it ended. */
  told?: boolean;
}

export interface TodoItem {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ToolContext {
  readonly state: ToolSessionState;
  readonly callId: string;
  readonly signal: AbortSignal;
  /** Report live output, e.g. shell output as it arrives. */
  progress(text: string): void;
}

export interface ToolOutput {
  /** What the model reads. */
  content: string;
  /** Structured data for the UI. Never sent to the model. */
  details?: Record<string, unknown>;
  isError?: boolean;
  /** Pictures for the model, such as a frame of the screen. Sent with the next requests, never logged. */
  images?: ToolImage[];
}

/** What a call does, for permission checks and the approval prompt. */
export interface ToolAction {
  /** The thing permission rules match against: a command for bash, a workspace-relative path for file tools. */
  subject: string;
  /** Absolute paths the call reads or writes. Used for scheduling and the workspace check. */
  paths: string[];
  /** One line for the approval prompt, e.g. "$ pnpm test" or "Edit src/a.ts". */
  title: string;
  /** Scheduling class for this call when it differs from the tool's kind (e.g. a subagent that only reads). */
  schedule?: ToolKind;
  /** The call asks to run outside the sandbox: it always needs the user's approval. */
  escapesSandbox?: boolean;
  /**
   * A review gate: the call cannot be taken back (send, delete, pay…), so it is asked about in
   * every mode, never left to the guardian or a session rule. The text says why.
   */
  gate?: string;
  /**
   * The kind permission checks use for this call, when it differs from the tool's: the
   * schedule tool lists jobs freely ("meta") but asks before creating one ("exec").
   */
  permission?: ToolKind;
}

export interface Tool<A = Record<string, unknown>> {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  kind: ToolKind;
  /**
   * "agents": also given to an agent that works with its own tools (Claude Code as itself), because
   * it has nothing like it. Not for what every agent has: reading, editing, a shell (Phase 13 §2).
   */
  offer?: "agents";
  /** Describe a call before it runs. Arguments are already validated. */
  describe(args: A, state: ToolSessionState): ToolAction;
  /** A preview for the approval prompt, such as the diff an edit would make. */
  preview?(args: A, state: ToolSessionState): Promise<string | undefined>;
  execute(args: A, ctx: ToolContext): Promise<ToolOutput>;
}

/**
 * What kind of failure it was (Phase 13 §8), kept in the log beside the message:
 * - fix-arguments: the call was wrong; send it again, right
 * - changed: the file or screen is not what the model last saw
 * - refused: the user, a rule or the sandbox said no
 * - try-later: network or a busy server; Fry has already tried twice
 * - needs-user: only the user can go on (sign in, plug in)
 */
export type ToolFailure = "fix-arguments" | "changed" | "refused" | "try-later" | "needs-user";

/** A failure the model should see as a plain message, not a stack trace. */
export class ToolError extends Error {
  constructor(
    message: string,
    readonly details?: Record<string, unknown>,
    readonly kind?: ToolFailure,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

// biome-ignore lint: tools have differently typed arguments
export type AnyTool = Tool<any>;
