import { reworkText, sinceThen, type StandingAssumption, standingAssumptions } from "./assumptions.js";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { agentParts } from "./models/resolve.js";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { environmentSnapshot, snapshotsEqual } from "./environment.js";
import type { AgentToolState, LoggedEvent, LoggedEventData, PermissionRequest, SessionEvent, TurnEndReason } from "./events.js";
import { type InstructionFile, loadInstructions, repoRoot } from "./instructions.js";
import type { MemoryStore } from "./memory/store.js";
import { type EventLog, SessionBusyError } from "./log.js";
import { AGENT_TOOL, checkPermission, type PermissionInput, type PermissionMode, type PermissionRules, SEARCH_TOOL, suggestRule, UNRESTRICTED } from "./permissions.js";
import { flaggedBecause, Guardian, GUARDIAN_MAX_BLOCKS, type GuardianContext } from "./guardian.js";
import { type AskService, type Assumption, type QuestionAnswer, type QuestionRequest, questionTools } from "./tools/ask-user.js";
import { changedPaths, editedPaths, singleEdits } from "./tools/edit.js";
import { displayPath, isInside, realPath } from "./tools/files.js";
import { closePage } from "./tools/page.js";
import { formQuestions } from "./mcp/form.js";
import { createExecBackend } from "./exec/index.js";
import type { ExecConfig } from "./exec/types.js";
import { lastSnapshot, isUsage, projectConversation, type SessionStats, sessionStats, unsaidNews } from "./projection.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { type AgentDefinition, type HookOutcome, type HookPayload, type HookRunner, NO_HOOKS } from "./extensions/types.js";
import {
  type ConversationMessage,
  type Effort,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  type Part,
  type StopReason,
  type StreamResult,
  type ToolCallPart,
  type ToolImage,
  type ToolSchema,
  type Usage,
  ZERO_USAGE,
} from "./provider.js";
import { addRule, cleanRule, parseRule, refusedEdit, rulesFile, TASTE_SYSTEM, TASTE_USAGE, tastePrompt, type TasteRule, type TasteStore } from "./taste.js";
import { type BudgetLimits, checkBudget } from "./budget.js";
import { contextSize, DEFAULT_CONTEXT, type ContextSettings, estimateConversationTokens, estimateTextTokens, usableWindow } from "./context/accounting.js";
import { type CacheReport, explainLastMiss, requestFingerprint, shortHash } from "./context/cache.js";
import { buildRestoreSet, chooseKeptTail, keepTailBudget, recentFiles, restoreBudget, type SummaryResult, writeSummary } from "./context/compact.js";
import type { CompactionTrigger } from "./context/events.js";
import { cacheIsCold, planPrune } from "./context/prune.js";
import { type StepStat, stepStats } from "./context/stats.js";
import { asideText, withUnfinishedCalls } from "./aside.js";
import { activeCompaction, conversationFor, eventsFor, prunedCalls, visibleEvents } from "./context/view.js";
import { DEFAULT_ALLOW_DOMAINS } from "./sandbox/policy.js";
import { SandboxRuntime } from "./sandbox/runtime.js";
import type { SandboxConfig } from "./sandbox/policy.js";
import { Redactor } from "./tools/redact.js";
import { Crew, type CrewHost } from "./helpers/crew.js";
import type { HelperRequest, HelperSettings, HelperView } from "./helpers/types.js";
import { withHelperTools } from "./tools/task.js";
import { localCommand, WorkKeeper, REVIEWER_PROMPT } from "./quality/keeper.js";
import { PLAN_NOTE, profileFor } from "./quality/profile.js";
import { detectProject, factsNote, projectCommand, type ProjectFacts, type ProjectStore } from "./quality/project.js";
import { ON_RECEIPT, receiptOf, receiptText } from "./quality/receipt.js";
import { type ProofFile, proofLine, type TurnProof } from "./quality/proof.js";
import { DEFAULT_QUALITY, type QualitySettings } from "./quality/settings.js";
import { scanInstructions } from "./untrusted.js";
import { builtinTools, createToolState, toolSchemas } from "./tools/registry.js";
import { Scheduler } from "./tools/scheduler.js";
import {
  type AnyTool,
  type SessionSearchHit,
  type SessionSearchQuery,
  type SessionSearchResult,
  type HelperService,
  type TodoItem,
  type ToolContext,
  ToolError,
  type ToolOutput,
  type ToolServices,
  type ToolSessionState,
} from "./tools/types.js";
import { coerceArgs, validateArgs } from "./tools/validate.js";
import { AgentBridge } from "./agents/session-bridge.js";
import { agentTakesTools, type AgentBackendHost, type AgentSpec, type AgentToolsOffer } from "./agents/types.js";
import { type ServedResult, startToolServer, type ToolServer } from "./agents/tool-server.js";

export interface SessionOptions {
  log: EventLog;
  provider: ModelProvider;
  model: ModelInfo;
  cwd: string;
  version: string;
  effort?: Effort;
  cacheRetention?: "short" | "long" | "none";
  systemPrompt?: string;
  /** Override for tests. */
  snapshot?: (cwd: string) => Record<string, string>;
  /** Tools the model may use. Defaults to the built-in set. */
  tools?: AnyTool[];
  /** Permission mode. On resume, the session's last mode is used when this is not given. */
  mode?: PermissionMode;
  rules?: PermissionRules;
  /** The user's config folder, searched for a personal AGENTS.md. */
  configDir?: string;
  /** Instruction files to send instead of searching for them; `false` sends none. */
  instructions?: InstructionFile[] | false;
  /** Folder for oversized tool output; each session gets a subfolder. */
  spillRoot?: string;
  /** Model calls allowed in one turn. */
  maxSteps?: number;
  redactor?: Redactor;
  /** Context thresholds; see DEFAULT_CONTEXT. */
  context?: Partial<ContextSettings>;
  budget?: BudgetLimits;
  /** A cheap model for titles and, when configured, summaries. */
  smallModel?: ModelInfo;
  /** The `summariser` role's model: used for compaction and handoff summaries when set (Phase 4 §4). */
  summariserModel?: ModelInfo;
  /** Workspace snapshots for undo and rewind. */
  checkpoints?: CheckpointStore;
  /** Set for subagents: they cannot start their own. */
  subagent?: { parentId: string; agent: string; forkUpto?: number; /** Keep a record of what it changed and checked. */ proof?: boolean };
  /** Helpers that work while the model goes on (Phase 14), and where copies of the project are kept. */
  helpers?: HelperSettings & { dataDir?: string; /** Run on a helper's work instead of the project's own tests and type check. */ checks?: string[] };
  /** Appended to the system prompt under "# Agent instructions" (custom agents, workflow steps). */
  systemPromptAppend?: string;
  /** Custom agents the task tool can start, besides explore and general. */
  agents?: AgentDefinition[];
  /** Shell hooks with the Claude Code contract. */
  hooks?: HookRunner;
  /** How often to look for finished background jobs, in ms; 0 turns it off. */
  jobPollMs?: number;
  /** OS sandbox for shell commands. Off when absent or `enabled: false`; never used in full mode. */
  sandbox?: SandboxConfig;
  /** Let claude, used as a model, search the web itself when Fry has no search service. */
  agentSearch?: boolean;
  /** Files the sandbox must never expose, such as Fry's key file. */
  secretFiles?: string[];
  /** ACP agent backends: a turn goes to one when the model's provider is "agent" (Phase 4 §5.3). */
  agentBackends?: AgentBackendHost;
  /** What Fry remembers between sessions (Phase 5 §2): snapshot at the first turn, SOUL.md, the memory tool. */
  memory?: MemoryStore;
  /** Extra tool services, such as scheduling jobs from a conversation (Phase 5 §7.4). */
  services?: Partial<ToolServices>;
  /** Auto mode's reviewer (the `guardian` role); else smallModel, else the session's model (Phase 6 §2). */
  guardianModel?: ModelInfo;
  /** Set for a subagent: the parent's guardian context, given the task the parent wrote. */
  guardianParent?: (delegatedTask: string) => GuardianContext;
  /** Where shell commands run: locally (default), in a Docker container, or over SSH (Phase 6 §4). User config only. */
  exec?: ExecConfig;
  /**
   * Somebody can answer questions here: the model gets ask_user and propose_plan (Phase 11 §3).
   * "few": it is told to stop asking after one round in a turn, not two. Absent for unattended runs.
   */
  questions?: "normal" | "few";
  /** What Fry does so that work is right and proven (Phase 12); see DEFAULT_QUALITY. */
  quality?: QualitySettings;
  /** The project's commands, with the user's corrections; worked out from its files when absent. */
  project?: ProjectStore;
  /** Where the user's corrections of Fry's code are noted (Phase 16 §2). Absent: they are not. */
  taste?: TasteStore;
  /** The `reviewer` role's model, for the second look at large changes; else the session's. */
  reviewerModel?: ModelInfo;
}

/** The parts of the checkpoint store the session uses. */
export interface CheckpointStore {
  snapshot(label: string): Promise<{ id: string; label: string } | undefined>;
  restore(id: string): Promise<{ before: { id: string }; changed: { path: string; status: string }[] }>;
  /** Lines changed in each file since a snapshot. */
  stat?(from: string): Promise<ProofFile[]>;
  /** A file as it was at a snapshot. */
  fileAt?(id: string, path: string): Promise<string | undefined>;
  patch?(from: string, maxChars: number): Promise<string>;
}

export interface ContextReport {
  usable: number;
  size: number;
  system: number;
  tools: number;
  conversation: { user: number; assistant: number; tool: number };
  free: number;
  compactions: number;
  prunedResults: number;
  settings: ContextSettings;
}

export interface ApprovalResponse {
  decision: "allow-once" | "allow-session" | "deny";
  feedback?: string;
  /** With "allow-once", for a shell command: run this instead. The model is told. */
  command?: string;
}

type Listener = (event: SessionEvent) => void;

interface Decision {
  allow: boolean;
  by: "mode" | "rule" | "user" | "floor" | "hook" | "guardian";
  /** The user changed the command before allowing it. */
  command?: string;
  rule?: string;
  reason?: string;
  feedback?: string;
  interrupted?: boolean;
  /** Auto mode: what the guardian said, logged with the decision. */
  review?: Omit<Extract<LoggedEventData, { type: "permission.reviewed" }>, "type" | "callId" | "name">;
}

interface CallOutcome {
  content: string;
  details?: Record<string, unknown>;
  images?: ToolImage[];
  isError: boolean;
  durationMs: number;
  decision?: Decision;
}

interface StepOutcome {
  calls: ToolCallPart[];
  stopReason: StopReason;
  halt: boolean;
  /** The provider said the request was too long for the context window. */
  overflow: boolean;
}

/** Below this many conversation tokens a model switch skips compaction: re-reading is cheaper than a summary. */
const SWITCH_COMPACT_TOKENS = 8_000;
const OVERFLOW = /prompt is too long|context.{0,20}(length|window|limit)|maximum context|too many (input )?tokens|context_length_exceeded|exceeds? the (model'?s? )?(context|token)/i;
const SUBAGENT_STEPS = 40;

const DEFAULT_MAX_STEPS = 100;
const NUDGE_AT = 3;
/** Tool results whose images are kept for the next requests. */
const KEPT_IMAGE_RESULTS = 3;
const HALT_AT = 6;

/** A message sent while Fry works: for the next step of the running turn, or for the turn after it. */
export interface WaitingMessage {
  id: string;
  text: string;
  when: "steer" | "next";
}

/** How long before a tool's result an agent gets a waiting message, so that it reads the message first. */
const STEER_LEAD_MS = 30;

/**
 * One conversation. A turn is one or more steps: the model is called, the tools it asks
 * for run, their results go back, and the model is called again until it answers without
 * tools. Every model call rebuilds its input from the log, so the log alone is enough to
 * resume, replay or audit a session.
 */
export class Session {
  private currentId: string;
  /** This object's lease holder id, and the sessions it holds (Phase 7 §4). */
  private readonly leaseHolder = randomUUID();
  private readonly leased = new Set<string>();
  private readonly opts: SessionOptions;
  private modelInfo: ModelInfo;
  private listeners = new Set<Listener>();
  /** Messages sent while Fry works that the model has not had yet, oldest first. */
  private inbox: WaitingMessage[] = [];
  /** Those handed to an agent backend, which has not taken them up yet. */
  private readonly onTheWay = new Set<string>();
  /** Messages that still waited when this session's last process ended. */
  private leftover: string[] = [];
  /** Tool calls running now. */
  private executing = 0;
  /** The calls that run now, for `/status`. */
  private readonly runningCalls = new Map<string, { title: string; since: number }>();
  private turnStart: { since: number; costBefore: number } | undefined;
  private stepNo = 0;
  /** Set while the user paused the work: resolves when it may go on. */
  private pause_: { promise: Promise<void>; resume: () => void } | undefined;
  private controller: AbortController | undefined;
  private shellController: AbortController | undefined;
  private sessionStartRan = false;
  /** Set by a PostToolUse hook answering `continue: false`; ends the turn after this step. */
  private hookStop: string | undefined;
  private running: Promise<void> | undefined;
  private tools: AnyTool[];
  private toolsByName: Map<string, AnyTool>;
  private schemas: ToolSchema[];
  /** Tools added while the session runs (Phase 8: /live), with their system prompt sections. */
  private readonly attached = new Map<string, { tools: AnyTool[]; prompt?: string }>();
  private baseTools: AnyTool[];
  private readonly state: ToolSessionState;
  private readonly redactor: Redactor;
  private permissionMode: PermissionMode;
  private sessionRules: string[] = [];
  private approvals = new Map<string, { request: PermissionRequest; input: PermissionInput; args?: Record<string, unknown>; resolve: (d: Decision) => void }>();
  private repeats = new Map<string, number>();
  /** Images from the latest tool results, by call id: sent with requests, never logged (Phase 8 §11). */
  private readonly images = new Map<string, ToolImage[]>();
  private readonly settings: ContextSettings;
  private precompute: { sessionId: string; uptoSeq: number; promise: Promise<SummaryResult>; controller: AbortController } | undefined;
  private lastCheckpointId: string | undefined;
  private checkpointChain: Promise<unknown> = Promise.resolve();
  private questions = new Map<string, { request: QuestionRequest; resolve: (a: QuestionAnswer[] | undefined) => void }>();
  /** What the model went ahead with this turn, with the log's place then. */
  private assumed: (Assumption & { seq: number })[] = [];
  /** Rounds of questions in this turn. */
  private rounds = 0;
  /** Helpers with a context of their own (Phase 14). */
  private readonly crew: Crew;
  private readonly helperSettings: NonNullable<SessionOptions["helpers"]>;
  private copyable = false;
  /** The log holds news of jobs or helpers that the model has not been given. */
  private untold = false;
  private isClosed = false;
  private childApprovals = new Map<string, { child: Session; request: PermissionRequest }>();
  private reportedJobs = new Set<string>();
  private jobTimer: NodeJS.Timeout | undefined;
  private budgetWarned = false;
  /** Auto mode: actions the guardian allowed (exact), and blocks in a row this turn. */
  private readonly guardianMemo = new Set<string>();
  private guardianBlocks = 0;
  private guardianBlockNotice = false;
  private reportedScans = new Set<string>();
  /** SOUL.md, read once: the system prompt stays the same for the whole session. */
  private readonly soul: string | undefined;
  private sandbox: SandboxRuntime | undefined;
  /** The agent backend behind this session, once a turn has used one. */
  private agentBridge: AgentBridge | undefined;
  /** The MCP server that hands attached tools (live control) to an agent backend; started when first needed. */
  private toolServer: Promise<ToolServer> | undefined;
  /** Orders the agent's calls to attached tools within one turn, as a step orders Fry's own. */
  private agentScheduler: Scheduler | undefined;
  private warnedAgentTools = false;
  private readonly quality: QualitySettings;
  /** Watches the work of a turn: evidence, quick checks, going in circles (Phase 12). */
  private readonly keeper: WorkKeeper;
  private facts: ProjectFacts | undefined;
  private readonly agentToolsSeen = new Set<string>();
  /** The snapshot from before the running turn, and the last one whose checks passed. */
  private turnCheckpoint: string | undefined;
  private goodCheckpoint: string | undefined;

  private constructor(id: string, opts: SessionOptions, mode: PermissionMode) {
    this.currentId = id;
    this.settings = { ...DEFAULT_CONTEXT, ...opts.context };
    this.opts = opts;
    this.modelInfo = opts.model;
    this.permissionMode = mode;
    this.baseTools = [...(opts.tools ?? builtinTools({ ...(opts.agents ? { agents: opts.agents } : {}) })), ...(opts.questions && !opts.subagent ? questionTools : [])];
    this.helperSettings = { ...opts.helpers };
    if (!opts.subagent && opts.helpers?.background) this.baseTools = withHelperTools(this.baseTools, opts.agents ?? [], true);
    this.crew = new Crew(this.crewHost());
    this.tools = [...this.baseTools].sort((a, b) => a.name.localeCompare(b.name));
    this.toolsByName = new Map(this.tools.map((t) => [t.name, t]));
    this.schemas = toolSchemas(this.tools);
    this.state = createToolState(opts.cwd, join(opts.spillRoot ?? join(tmpdir(), "fry-spill"), id));
    this.redactor = opts.redactor ?? new Redactor();
    this.soul = opts.subagent || opts.systemPrompt ? undefined : opts.memory?.soul();
    const quality = { ...DEFAULT_QUALITY, ...opts.quality };
    // A subagent answers to its parent, whose record covers its work.
    this.quality = opts.subagent ? { ...quality, proof: false, sendBack: false, review: false, format: false, profile: "off", ...(opts.subagent.proof ? { proof: true } : {}) } : quality;
    this.keeper = this.createKeeper();
    this.state.services = {
      holdsSecret: (text) => this.redactor.redact(text) !== text,
      page: {
        allowDomains: this.sandboxDomains(),
        open: () => this.permissionMode === "full" || this.permissionMode === UNRESTRICTED,
        mayRead: (path) => checkPermission({ tool: "read", kind: "read", subject: displayPath(this.opts.cwd, path), paths: [path], root: this.opts.cwd }, this.permissionMode, this.effectiveRules()).decision === "allow",
      },
      ...opts.services,
      ...(opts.memory ? { memory: opts.memory } : {}),
      searchSessions: (q) => this.searchSessions(q),
      searchAll: (query, limit) => opts.log.search(query, { limit, exclude: this.lineage(), topLevelOnly: true }),
      transcript: (sessionId) => this.transcriptOf(sessionId),
      ...(opts.questions && !opts.subagent ? { ask: this.askService() } : {}),
      ...(opts.subagent ? {} : { helpers: this.helperService() }),
    };
    const exec = createExecBackend(opts.exec, {
      workspace: opts.cwd,
      sessionId: id,
      ...(process.env.XDG_RUNTIME_DIR ? { runDir: join(process.env.XDG_RUNTIME_DIR, "fry") } : {}),
      notify: (text) => void this.record({ type: "notice", level: "info", text }),
    });
    if (exec) this.state.exec = exec;
    // A container or remote host replaces the OS sandbox: bash never wraps those commands.
    if (!exec && opts.sandbox && opts.sandbox.enabled !== false) {
      const runtime = new SandboxRuntime(opts.sandbox, {
        workspace: opts.cwd,
        tmpDir: join(tmpdir(), `fry-${process.getuid?.() ?? "user"}`, `sandbox-${id}`),
        socketDir: process.env.XDG_RUNTIME_DIR ?? tmpdir(),
        ...(opts.secretFiles ? { secretFiles: opts.secretFiles } : {}),
      });
      this.sandbox = runtime;
      this.state.sandbox = {
        active: () => this.sandboxActive(),
        tmpDir: runtime.tmpDir,
        prepare: (script, cwd, env, reach) => runtime.prepare(script, cwd, this.permissionMode === "plan", env, reach),
        blockedNote: () => runtime.blockedNote(),
      };
    }
    const poll = opts.jobPollMs ?? 1000;
    if (poll > 0) {
      this.jobTimer = setInterval(() => this.checkJobs(), poll);
      this.jobTimer.unref();
    }
  }

  /** The hosts commands may reach without asking, also where there is no sandbox to hold them to it. */
  private sandboxDomains(): string[] {
    return this.opts.sandbox?.network === "off" ? [] : [...DEFAULT_ALLOW_DOMAINS, ...(this.opts.sandbox?.allowDomains ?? [])];
  }

  /** Shell commands run sandboxed: a sandbox is configured and the mode is not full. */
  sandboxActive(): boolean {
    return this.sandbox !== undefined && this.permissionMode !== "full" && this.permissionMode !== UNRESTRICTED;
  }

  /** The current session id. It changes when the session hands off to a fresh one. */
  get id(): string {
    return this.currentId;
  }

  static create(opts: SessionOptions): Session {
    const ref = modelRef(opts.model);
    const parentId = opts.subagent?.parentId;
    const id = opts.log.createSession({ cwd: opts.cwd, model: ref, ...(parentId ? { parentId } : {}) });
    opts.log.append(id, {
      type: "session.started",
      cwd: opts.cwd,
      model: ref,
      version: opts.version,
      ...(parentId ? { parentId, kind: "subagent" as const } : {}),
    });
    if (parentId && opts.subagent?.forkUpto !== undefined) {
      opts.log.append(id, { type: "context.fork", parentId, uptoSeq: opts.subagent.forkUpto });
    }
    const session = new Session(id, opts, opts.mode ?? "ask");
    session.lease(id);
    if (session.permissionMode !== "ask") session.record({ type: "mode.changed", mode: session.permissionMode });
    return session;
  }

  static resume(id: string, opts: SessionOptions): Session {
    if (!opts.log.getSession(id)) throw new Error(`No session ${id}`);
    // Refuse before building anything when another process is writing this session.
    const busy = opts.log.leaseHolder(id);
    if (busy && busy.pid !== process.pid) throw new SessionBusyError(id, busy);
    const events = opts.log.events(id);
    let mode: PermissionMode = "ask";
    let todos: TodoItem[] = [];
    const waiting = new Map<string, string>();
    for (const e of events) {
      if (e.type === "inbox.added") waiting.set(e.id, e.text);
      if (e.type === "inbox.removed") waiting.delete(e.id);
      if (e.type === "mode.changed") mode = e.mode;
    }
    todos = todosFrom(events);
    // It was allowed for that sitting only: whoever opens the session again starts by being asked.
    const lapsed = mode === UNRESTRICTED && opts.mode !== UNRESTRICTED;
    const session = new Session(id, opts, mode);
    session.lease(id);
    session.state.todos = todos;
    if (lapsed) session.setMode(opts.mode ?? "ask");
    // Fry stopped with messages waiting. Sending them now, unasked, could surprise: they are given back.
    session.leftover = [...waiting.values()];
    for (const id of waiting.keys()) session.record({ type: "inbox.removed", id, reason: "returned" });
    if (sessionStats(events).model !== modelRef(opts.model)) {
      session.record({ type: "model.changed", model: modelRef(opts.model) });
    }
    if (opts.mode && opts.mode !== mode) session.setMode(opts.mode);
    if (!opts.subagent) session.findHelpers(events);
    return session;
  }

  /** Helpers that were at work when Fry was closed: they wait for the user's word, and the model learns that they stopped. */
  private findHelpers(events: readonly LoggedEvent[]): void {
    const left = this.crew.restore(events);
    const fresh = left.filter((id) => events.findLast((e) => e.type.startsWith("helper.") && "id" in e && e.id === id)?.type !== "helper.note");
    if (fresh.length === 0) return;
    for (const id of fresh) {
      const h = this.crew.views().find((v) => v.id === id)!;
      this.record({ type: "helper.note", id, text: `Fry was closed while helper ${id} (${h.description}) worked. It does not work now. Only the user can let it go on.` });
    }
    this.record({ type: "notice", level: "warning", text: `Fry was closed while ${fresh.length === 1 ? "a helper" : `${fresh.length} helpers`} worked: ${fresh.join(", ")}. /helpers go ${fresh[0]} lets it go on, /helpers drop ${fresh[0]} forgets it.` });
  }

  // ── state ──────────────────────────────────────────────────────

  get model(): ModelInfo {
    return this.modelInfo;
  }

  get effort(): Effort | undefined {
    return this.opts.effort;
  }

  setEffort(effort: Effort | undefined): void {
    if (effort) this.opts.effort = effort;
    else delete this.opts.effort;
  }

  /** The system prompt: fixed for the life of the session, unless tools are attached. */
  private get systemText(): string {
    const base = this.opts.systemPrompt ?? SYSTEM_PROMPT;
    const soul = this.soul ? `${base}\n\n# Personality\n\n${this.soul}` : base;
    const withAgent = this.opts.systemPromptAppend ? `${soul}\n\n# Agent instructions\n\n${this.opts.systemPromptAppend.trim()}` : soul;
    const sections = [...this.attached.values()].flatMap((a) => (a.prompt ? [a.prompt.trim()] : []));
    return sections.length > 0 ? `${withAgent}\n\n${sections.join("\n\n")}` : withAgent;
  }

  /**
   * Add a group of tools, and a system prompt section, to this session (Phase 8: /live). The
   * next request carries them, so the prompt cache starts again once. A group with the same
   * name is replaced.
   */
  attachTools(group: string, tools: AnyTool[], prompt?: string): void {
    const taken = new Set(this.baseTools.map((t) => t.name));
    for (const [name, other] of this.attached) if (name !== group) for (const t of other.tools) taken.add(t.name);
    const clash = tools.find((t) => taken.has(t.name));
    if (clash) throw new Error(`This session already has a tool called ${clash.name}.`);
    this.attached.set(group, { tools, ...(prompt ? { prompt } : {}) });
    this.rebuildTools();
  }

  /**
   * Whether tools attached now would reach the model: always for Fry's own models; for an
   * agent backend only when Fry can hand it tools (Claude Code). A string says why not.
   */
  attachedToolsReach(): true | string {
    if (this.modelInfo.provider !== "agent") return true;
    const spec = this.opts.agentBackends?.get(agentParts(this.modelInfo).agentId);
    if (agentTakesTools(spec)) return true;
    return `${this.modelInfo.name} cannot use Fry's own tools; live control works with Fry's models (an API key) or with Claude Code (agent/claude). Switch with /model.`;
  }

  /** Remove a group added with attachTools. */
  detachTools(group: string): void {
    if (this.attached.delete(group)) this.rebuildTools();
  }

  private rebuildTools(): void {
    this.tools = [...this.baseTools, ...[...this.attached.values()].flatMap((a) => a.tools)].sort((a, b) => a.name.localeCompare(b.name));
    this.toolsByName = new Map(this.tools.map((t) => [t.name, t]));
    this.schemas = toolSchemas(this.tools);
  }

  private get hooks(): HookRunner {
    return this.opts.hooks ?? NO_HOOKS;
  }

  private hookPayload(extra: Partial<HookPayload> = {}): HookPayload {
    return { sessionId: this.id, cwd: this.opts.cwd, mode: this.permissionMode, ...extra };
  }

  /** Show hook messages to the user; they are logged so a replay shows them too. */
  private hookMessages(event: string, outcome: HookOutcome): void {
    for (const text of outcome.messages) if (text.trim()) this.record({ type: "hook.message", event, text: text.trim() });
  }

  get mode(): PermissionMode {
    return this.permissionMode;
  }

  private firstPrompt(): string {
    for (const e of this.events()) if (e.type === "user.message") return e.text;
    return "";
  }

  /** For a subagent's guardian: the user's own messages and todos, plus the task the agent wrote. */
  guardianContextFor(delegatedTask: string): GuardianContext {
    return { ...this.guardianContext(), delegatedTask };
  }

  /** Add a notice to the log, shown by every client. */
  notice(level: "info" | "warning", text: string): void {
    void this.record({ type: "notice", level, text });
  }

  setMode(mode: PermissionMode): void {
    if (mode === this.permissionMode) return;
    this.permissionMode = mode;
    this.record({ type: "mode.changed", mode });
    if (mode === "auto" && !this.guardianModel()) {
      this.record({
        type: "notice",
        level: "info",
        text: "Auto mode needs an API model to review actions, and this session has none (an agent backend cannot be the guardian). Fry will ask you instead. Set one with the guardian role, e.g. \"roles\": { \"guardian\": \"haiku\" }.",
      });
    }
    // Calls waiting for approval are judged again: switching to full mode answers them.
    for (const [id, entry] of this.approvals) {
      const verdict = checkPermission(entry.input, mode, this.effectiveRules());
      if (verdict.decision === "ask") continue;
      this.settleApproval(id, {
        allow: verdict.decision === "allow",
        by: verdict.by,
        ...(verdict.rule ? { rule: verdict.rule } : {}),
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
  }

  private effectiveRules(): PermissionRules {
    return { ...this.opts.rules, allow: [...(this.opts.rules?.allow ?? []), ...this.sessionRules] };
  }

  /** Questions waiting for the user. */
  get pendingQuestions(): readonly QuestionRequest[] {
    return [...this.questions.values()].map((q) => q.request);
  }

  /** What the model went ahead with, that the user can still object to. */
  get assumptions(): readonly Assumption[] {
    return this.assumed;
  }

  get todos(): readonly TodoItem[] {
    return this.state.todos;
  }

  /** What a waiting call would do, as the model wrote it: the log has the call only later when an agent runs it. */
  approvalArgs(callId: string): Record<string, unknown> | undefined {
    return this.approvals.get(callId)?.args ?? this.childApprovals.get(callId)?.child.approvalArgs(callId);
  }

  get pendingApprovals(): readonly PermissionRequest[] {
    return [...[...this.approvals.values()].map((a) => a.request), ...[...this.childApprovals.values()].map((a) => a.request)];
  }

  /** Rules added with "allow for this session". */
  get allowedThisSession(): readonly string[] {
    return this.sessionRules;
  }

  get busy(): boolean {
    return this.running !== undefined;
  }

  get queued(): readonly string[] {
    return this.inbox.map((m) => m.text);
  }

  /** Messages the model has not had yet. */
  /** What goes on right now, without asking a model. */
  get work(): { since?: number; costBefore: number; step: number; paused: boolean; calls: { title: string; since: number }[]; jobs: { id: string; command: string }[] } {
    return {
      ...(this.turnStart ? { since: this.turnStart.since } : {}),
      costBefore: this.turnStart?.costBefore ?? 0,
      step: this.stepNo,
      paused: this.pause_ !== undefined,
      calls: [...this.runningCalls.values()],
      jobs: [...this.state.jobs.values()].filter((j) => j.exitCode === undefined).map((j) => ({ id: j.id, command: j.command })),
    };
  }

  /**
   * Let the steps that run finish, and start no new one until `resume`, a message or a stop.
   * False when nothing runs, or an agent works with its own tools, where Fry cannot hold it.
   */
  pause(): boolean {
    if (!this.running || (this.modelInfo.provider === "agent" && !this.harnessed())) return false;
    if (!this.pause_) {
      let resume = () => {};
      const promise = new Promise<void>((r) => (resume = r));
      this.pause_ = { promise, resume };
    }
    return true;
  }

  /** Go on after `pause`. False when it was not paused. */
  resume(): boolean {
    const paused = this.pause_;
    this.pause_ = undefined;
    paused?.resume();
    return paused !== undefined;
  }

  /** Wait while the work is paused, at most until it is stopped. */
  private async whilePaused(signal: AbortSignal): Promise<void> {
    while (this.pause_ && !signal.aborted) {
      const { promise } = this.pause_;
      await new Promise<void>((done) => {
        signal.addEventListener("abort", () => done(), { once: true });
        void promise.then(done);
      });
    }
  }

  /** Start the agent behind the model now, so that the first message does not wait for it. */
  async warm(): Promise<void> {
    if (this.running || this.modelInfo.provider !== "agent" || !this.opts.agentBackends) return;
    this.agentBridge ??= new AgentBridge(this.agentBridgeHost(), this.opts.agentBackends);
    await this.agentBridge.warm();
  }

  /**
   * Answer a question on the side, from a copy of the conversation and without tools, while the
   * work goes on. Neither the question nor the answer becomes part of the conversation.
   */
  async aside(question: string, signal: AbortSignal = new AbortController().signal): Promise<string> {
    const model = this.modelInfo;
    const started = performance.now();
    let answer = "";
    let usage: Usage = ZERO_USAGE;
    if (model.provider === "agent") {
      if (!this.opts.agentBackends) throw new Error("Agents are not available in this session.");
      this.agentBridge ??= new AgentBridge(this.agentBridgeHost(), this.opts.agentBackends);
      ({ answer, usage } = await this.agentBridge.aside(asideText(question), signal));
    } else {
      const stream = this.opts.provider.stream({
        model,
        system: this.systemText,
        // Same system text and tools as the main request, so that it reads from the same cache.
        messages: [...withUnfinishedCalls(this.withImages(conversationFor(this.opts.log, this.id, this.opts.cwd))), { role: "user", text: asideText(question) }],
        tools: this.schemas,
        sessionId: this.id,
        ...(this.opts.effort ? { effort: this.opts.effort } : {}),
        ...(this.opts.cacheRetention ? { cacheRetention: this.opts.cacheRetention } : {}),
        signal,
      });
      for await (const event of stream) {
        if (event.type !== "done") continue;
        usage = event.result.usage;
        if (event.result.error) throw new Error(event.result.error);
        answer = event.result.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
      }
    }
    answer = this.redactor.redact(answer) || "The model gave no answer without its tools. Ask it in the conversation instead.";
    this.record({ type: "aside.answered", question, answer, model: modelRef(model), usage, durationMs: Math.round(performance.now() - started) });
    return answer;
  }

  get waiting(): readonly WaitingMessage[] {
    return this.inbox;
  }

  /** Whether a message sent now reaches the model in the middle of its work, not only when it is done. */
  get steerable(): boolean {
    if (this.modelInfo.provider !== "agent") return true;
    return this.opts.agentBackends?.get(agentParts(this.modelInfo).agentId)?.protocol === "claude-code";
  }

  get toolNames(): string[] {
    return this.tools.map((t) => t.name);
  }

  events(): LoggedEvent[] {
    return this.opts.log.events(this.id);
  }

  /** The project folder. */
  get cwd(): string {
    return this.opts.cwd;
  }

  stats(): SessionStats {
    return sessionStats(this.events());
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setModel(model: ModelInfo): void {
    if (modelRef(model) === modelRef(this.modelInfo)) return;
    this.modelInfo = model;
    this.record({ type: "model.changed", model: modelRef(model) });
  }

  /**
   * Switch models mid-session (Phase 4 §2.4). A short conversation switches at once; a longer
   * one is compacted first with the current model, so the new model starts from a summary
   * instead of a cold copy of the whole history. Switching to or from an agent backend
   * compacts whenever there is any conversation. If compaction fails the switch still happens.
   * While a turn runs there is no compaction: the next step simply uses the new model.
   */
  async switchModel(model: ModelInfo, signal?: AbortSignal): Promise<{ compacted: boolean; savedTokens?: number }> {
    if (modelRef(model) === modelRef(this.modelInfo)) return { compacted: false };
    const conversation = Math.max(this.contextTokens() - this.fixedTokens(), 0);
    const hasConversation = visibleEvents(this.events()).some((e) => e.type === "user.message");
    // Another model of the same agent keeps the agent's session, and so its context.
    const sameAgent = model.provider === "agent" && this.modelInfo.provider === "agent" && agentParts(model).agentId === agentParts(this.modelInfo).agentId;
    const agentSwitch = !sameAgent && (model.provider === "agent" || this.modelInfo.provider === "agent");
    const wanted = !this.running && hasConversation && !sameAgent && (agentSwitch || conversation >= SWITCH_COMPACT_TOKENS);
    let compacted = false;
    let savedTokens: number | undefined;
    if (wanted) {
      try {
        compacted = await this.compact({ trigger: "model-switch", ...(signal ? { signal } : {}) });
      } catch {
        compacted = false;
      }
      if (compacted) {
        const last = visibleEvents(this.events()).findLast((e) => e.type === "context.compacted");
        if (last?.type === "context.compacted") savedTokens = Math.max(last.tokensBefore - last.tokensAfter, 0);
      }
    }
    this.modelInfo = model;
    this.record({ type: "model.changed", model: modelRef(model), ...(wanted ? { compacted } : {}) });
    if (wanted) {
      this.record(
        compacted
          ? { type: "notice", level: "info", text: `Compacted before switching to ${model.name}${savedTokens !== undefined ? ` (saved ${formatK(savedTokens)} tokens)` : ""}.` }
          : { type: "notice", level: "warning", text: `Could not compact before switching, so ${model.name} reads the full history.` },
      );
    }
    return { compacted, ...(savedTokens !== undefined ? { savedTokens } : {}) };
  }

  // ── input ──────────────────────────────────────────────────────

  /**
   * Send a message. While a turn is running it waits: until the next step of that turn ("steer",
   * the default) or until the turn is over ("next"). Resolves when the session is idle again.
   */
  prompt(text: string, opts: { when?: WaitingMessage["when"] } = {}): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return this.running ?? Promise.resolve();
    if (this.running) {
      // Words sent while a question waits are the answer to it.
      const asked = this.pendingQuestions[0];
      if (asked && (opts.when ?? "steer") === "steer") this.answer(asked.id, [{ text: trimmed }]);
      else this.wait(trimmed, opts.when ?? "steer");
      return this.running;
    }
    this.running = this.drain(trimmed).finally(() => {
      this.running = undefined;
      this.emit({ type: "turn.idle", sessionId: this.id });
    });
    return this.running;
  }

  /**
   * Send a message that the model gets at once. Commands that are running go on in the background;
   * when something else is going on (a reply being written, a subagent), it is cut short instead.
   */
  promptNow(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed || !this.running) return this.prompt(trimmed);
    this.wait(trimmed, "steer", true);
    this.hurry();
    return this.running;
  }

  /** Deliver a message that already waits at once. False when it no longer waits. */
  sendNow(id: string): boolean {
    const message = this.inbox.find((m) => m.id === id);
    if (!message || !this.running) return false;
    message.when = "steer";
    this.inbox = [message, ...this.inbox.filter((m) => m !== message)];
    this.hurry();
    return true;
  }

  /** End what the model waits for, so that the first waiting message reaches it. */
  private hurry(): void {
    const commands = [...this.state.detachable.values()];
    if (this.steerable && commands.length > 0 && commands.length === this.executing && this.pendingApprovals.length === 0) for (const detach of commands) detach();
    else this.stopWork();
  }

  private wait(text: string, when: WaitingMessage["when"], first = false): void {
    const message: WaitingMessage = { id: randomUUID().slice(0, 8), text, when };
    if (first) this.inbox.unshift(message);
    else this.inbox.push(message);
    // Logged before it is shown, so a crash cannot lose it.
    this.record({ type: "inbox.added", ...message });
    this.emit({ type: "turn.queued", sessionId: this.id, text, queueLength: this.inbox.length });
    // Saying something is a way to go on.
    if (when === "steer") this.resume();
    // An agent with tools of its own takes it up at its next step; with Fry's, see callForAgent.
    if (this.modelInfo.provider === "agent" && !this.harnessed()) this.offerSteers();
  }

  /** Take a waiting message back, the last one unless named: it is not sent. Undefined when the model has it already. */
  takeBack(id?: string): string | undefined {
    const message = id ? this.inbox.find((m) => m.id === id) : this.inbox.at(-1);
    if (!message || this.onTheWay.has(message.id)) return undefined;
    this.leave(message, "returned");
    this.emit({ type: "turn.queued", sessionId: this.id, text: "", queueLength: this.inbox.length });
    return message.text;
  }

  /** Messages that waited when Fry last stopped with this session open. Given once. */
  takeLeftover(): string[] {
    return this.leftover.splice(0);
  }

  private leave(message: WaitingMessage, reason: "delivered" | "returned"): void {
    this.inbox = this.inbox.filter((m) => m !== message);
    this.onTheWay.delete(message.id);
    this.record({ type: "inbox.removed", id: message.id, reason });
  }

  /** Hand waiting messages to the agent in the middle of its turn. True when it took any. */
  private offerSteers(): boolean {
    let any = false;
    for (const m of this.inbox) {
      if (m.when !== "steer" || this.onTheWay.has(m.id) || !this.agentBridge?.steer(m.id, m.text)) continue;
      this.onTheWay.add(m.id);
      any = true;
    }
    return any;
  }

  /**
   * Stop the step in flight, its tools and any approval prompts. Messages that were waiting are
   * not sent: they are returned, so a client can give them back to the user (or say they are gone).
   */
  abort(): string[] {
    const back = this.inbox.map((m) => m.text);
    for (const m of [...this.inbox]) this.leave(m, "returned");
    this.stopWork();
    return back;
  }

  /** Stop what runs now; waiting messages stay and start the next turn. */
  private stopWork(): void {
    this.controller?.abort();
    this.shellController?.abort();
  }

  /** Answer a question: one answer for each, an empty one for "you decide". False when it was answered already. */
  answer(id: string, answers: QuestionAnswer[]): boolean {
    const open = this.questions.get(id);
    if (!open) return false;
    this.closeQuestion(id, open.request.questions.map((_, i) => answers[i] ?? {}));
    return true;
  }

  private closeQuestion(id: string, answers: QuestionAnswer[] | undefined): void {
    const open = this.questions.get(id);
    if (!open) return;
    this.questions.delete(id);
    open.resolve(answers);
    this.emit({ type: "question.closed", sessionId: this.id, id });
  }

  /** Ask the user something from outside a turn, such as a routine that comes to a risky step. Undefined when it was stopped. */
  question(request: Omit<QuestionRequest, "id">, signal: AbortSignal): Promise<QuestionAnswer[] | undefined> {
    return this.ask(request, signal);
  }

  private ask(request: Omit<QuestionRequest, "id">, signal: AbortSignal): Promise<QuestionAnswer[] | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    const id = randomUUID().slice(0, 8);
    return new Promise((resolve) => {
      const onAbort = () => this.closeQuestion(id, undefined);
      signal.addEventListener("abort", onAbort, { once: true });
      this.questions.set(id, {
        request: { id, ...request },
        resolve: (a) => {
          signal.removeEventListener("abort", onAbort);
          resolve(a);
        },
      });
      this.emit({ type: "question.asked", sessionId: this.id, request: { id, ...request } });
      if (this.hooks.has("Notification")) void this.hooks.run("Notification", this.hookPayload({ message: `Fry asks: ${request.questions[0]?.question ?? ""}` })).catch(() => {});
    });
  }

  private askService(): AskService {
    return {
      ask: (request, signal) => this.ask(request, signal),
      round: () => ++this.rounds >= (this.opts.questions === "few" ? 1 : 2),
      assume: (a) => {
        const assumption = { id: randomUUID().slice(0, 8), ...a };
        this.assumed.push({ ...assumption, seq: this.events().at(-1)?.seq ?? 0 });
        this.emit({ type: "assumption.made", sessionId: this.id, assumption });
      },
      planMode: () => this.permissionMode === "plan",
      approvePlan: (steps, askFirst) => {
        // Only out of plan mode, or to a stricter one: a plan never widens what the user set.
        if (askFirst) this.setMode("ask");
        else if (this.permissionMode === "plan") this.setMode("auto-edit");
        this.state.todos = steps.map((content) => ({ content, status: "pending" }));
      },
    };
  }

  /**
   * An MCP server asks for input (Phase 11 §3): the same card, with the server's name. Declined when
   * nobody can answer, and for anything that looks like a secret.
   */
  async askForServer(server: string, message: string, schema: unknown, signal: AbortSignal): Promise<{ action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> }> {
    const form = this.opts.questions && !this.opts.subagent ? formQuestions(message, schema) : undefined;
    if (!form) return { action: "decline" };
    const answers = await this.ask({ questions: form.questions, from: server }, signal);
    if (!answers) return { action: "cancel" };
    const content = form.read(answers);
    return content ? { action: "accept", content } : { action: "decline" };
  }

  /**
   * The user disagrees with an assumption: the model hears it at its next step, with what was done
   * since then. False when there is no such assumption.
   */
  object(id: string, text: string): boolean {
    const a = this.assumed.find((x) => x.id === id);
    if (!a || !text.trim()) return false;
    this.assumed = this.assumed.filter((x) => x !== a);
    void this.disagree(a, text);
    return true;
  }

  /** What was assumed in this whole session and still stands, the oldest first, with what came after it. */
  get standing(): StandingAssumption[] {
    return standingAssumptions(this.events(), this.opts.cwd);
  }

  /** Disagree with any of `standing`, also one of an earlier turn. */
  async objectTo(a: StandingAssumption, text: string): Promise<void> {
    this.assumed = this.assumed.filter((x) => x.assumed !== a.assumed || x.question !== a.question);
    await this.disagree(a, text);
  }

  private async disagree(a: { seq: number; assumed: string; question: string }, text: string): Promise<void> {
    const since = this.standing.find((x) => x.assumed === a.assumed && x.question === a.question) ?? sinceThen(this.events(), a.seq, this.opts.cwd);
    await this.prompt(`About your assumption "${a.assumed}" (${a.question}): ${text.trim()}\n\n<assumption-rejected>${reworkText(since)}</assumption-rejected>`);
  }

  /** Answer a permission request. */
  respond(callId: string, response: ApprovalResponse): void {
    const child = this.childApprovals.get(callId);
    if (child) {
      child.child.respond(callId, response);
      return;
    }
    const entry = this.approvals.get(callId);
    if (!entry) return;
    // A gated action is allowed once at most: no rule may cover the next one.
    if (response.decision === "allow-session" && entry.request.gate) response = { ...response, decision: "allow-once" };
    if (response.decision === "allow-session") {
      const rule = entry.request.suggestedRule;
      if (!this.sessionRules.includes(rule)) this.sessionRules.push(rule);
      // Other calls waiting on the same rule are covered by it now.
      for (const [id, other] of this.approvals) {
        if (id !== callId && other.request.suggestedRule === rule) this.settleApproval(id, { allow: true, by: "rule", rule });
      }
    }
    this.settleApproval(callId, {
      allow: response.decision !== "deny",
      by: "user",
      ...(response.decision === "allow-session" ? { rule: entry.request.suggestedRule } : {}),
      ...(response.feedback ? { feedback: response.feedback } : {}),
      ...(response.decision === "allow-once" && response.command?.trim() ? { command: response.command.trim() } : {}),
    });
  }

  /** Run a command the user typed with "!". The output reaches the model with the next message. */
  async runShell(command: string): Promise<void> {
    const bash = this.toolsByName.get("bash");
    const trimmed = command.trim();
    if (!bash || !trimmed) return;
    const controller = new AbortController();
    this.shellController = controller;
    this.emit({ type: "shell.started", sessionId: this.id, command: trimmed });
    let output: string;
    let exitCode: number | null = null;
    try {
      const out = await bash.execute({ command: trimmed, timeout: 600 }, {
        state: this.state,
        callId: `shell-${Date.now()}`,
        signal: controller.signal,
        progress: (text) => this.emit({ type: "shell.progress", sessionId: this.id, text }),
      });
      output = out.content;
      const code = out.details?.exitCode;
      // A stopped or timed-out command has no exit code; its output says why.
      exitCode = typeof code === "number" ? code : out.details?.interrupted || out.details?.timedOut ? null : out.isError ? 1 : 0;
    } catch (error) {
      output = error instanceof Error ? error.message : String(error);
      exitCode = null;
    } finally {
      if (this.shellController === controller) this.shellController = undefined;
    }
    this.record({ type: "user.shell", command: trimmed, output: this.redactor.redact(output), exitCode });
  }

  /** Record a finished workflow run, so the model sees its result with the next message. */
  recordWorkflowResult(result: { runId: string; name: string; status: "done" | "failed" | "stopped"; output: string; error?: string; cost: number }): void {
    this.record({ type: "workflow.result", ...result, output: this.redactor.redact(result.output) });
  }

  /** Whether a "!" command is running. */
  get shellRunning(): boolean {
    return this.shellController !== undefined;
  }

  /**
   * Record that the user attached these files in full, so the model may edit them without
   * reading them again. Files that change afterwards still need a fresh read.
   */
  markRead(paths: readonly string[]): void {
    // The tools know files by their real path (on a Mac, /tmp is itself a link).
    for (const p of paths) this.state.files.mark(realPath(p));
  }

  // ── turns ──────────────────────────────────────────────────────

  private async drain(first: string): Promise<void> {
    let next: string | undefined = first;
    while (next !== undefined) {
      // From the start of the turn, so that stopping right after sending works too.
      const controller = (this.controller = new AbortController());
      this.turnStart = { since: Date.now(), costBefore: this.stats().total.cost };
      this.stepNo = 0;
      try {
        await this.runTurn(next, controller);
      } finally {
        this.controller = undefined;
        this.turnStart = undefined;
        this.resume();
      }
      // What the agent did not take up before it ended starts a turn of its own.
      this.onTheWay.clear();
      const waiting = this.inbox[0];
      if (waiting) this.leave(waiting, "delivered");
      // News that came too late for the turn starts one, unless the user has just stopped the model.
      next = waiting?.text ?? (this.hasNews && !controller.signal.aborted && !this.isClosed ? this.newsLine() : undefined);
    }
  }

  private async runTurn(text: string, controller: AbortController): Promise<void> {
    const { log, cwd } = this.opts;
    const before = log.events(this.id);

    this.facts = undefined;
    const commands = this.quality.commands ? factsNote(this.projectFacts()) : undefined;
    const snapshot = {
      ...(this.opts.snapshot ?? environmentSnapshot)(cwd),
      "permission mode": this.permissionMode,
      ...(commands ? { "project commands": commands } : {}),
      ...(this.profile()?.alwaysPlan ? { "way of working": PLAN_NOTE } : {}),
    };
    if (!snapshotsEqual(lastSnapshot(before), snapshot)) this.record({ type: "context.snapshot", values: snapshot });
    const continues = before.some((e) => e.type === "context.handoff" || e.type === "context.fork");
    const isFirst = !before.some((e) => e.type === "user.message") && !continues;
    if (isFirst) {
      const files = this.currentInstructions();
      if (files.length > 0) this.record({ type: "context.instructions", files });
    } else {
      this.recordInstructionChanges(before);
    }
    // Hooks: SessionStart once per session object, then UserPromptSubmit for every prompt.
    const hookContext: string[] = [];
    if (!this.sessionStartRan && this.hooks.has("SessionStart")) {
      this.sessionStartRan = true;
      const started = await this.hooks.run("SessionStart", this.hookPayload({ source: before.some((e) => e.type === "user.message") ? "resume" : "startup" }));
      this.hookMessages("SessionStart", started);
      if (started.context) hookContext.push(started.context);
    }
    if (this.hooks.has("UserPromptSubmit")) {
      const submitted = await this.hooks.run("UserPromptSubmit", this.hookPayload({ prompt: text }));
      this.hookMessages("UserPromptSubmit", submitted);
      const refused = submitted.block ?? submitted.stop;
      if (refused !== undefined) {
        this.record({ type: "notice", level: "warning", text: `A hook blocked this message: ${refused || "no reason given"}` });
        return;
      }
      if (submitted.context) hookContext.push(submitted.context);
    }
    // Auto mode: blocks in a row are counted per turn.
    this.guardianBlocks = 0;
    this.guardianBlockNotice = false;
    this.rounds = 0;
    this.assumed = [];
    await this.checkpointChain;
    if (this.opts.taste && !this.opts.subagent) {
      await this.opts.taste.look(this.opts.checkpoints, (t) => this.redactor.redact(t));
      if (this.opts.taste.worthTelling()) this.record({ type: "notice", level: "info", text: "You have corrected Fry's code a few times. /taste proposes a rule from that, so that you need not again." });
    }
    this.turnCheckpoint = await this.checkpoint("before turn");
    this.goodCheckpoint = undefined;
    this.keeper.begin(text);
    // Work of helpers comes in after the checkpoint, so one /undo takes it back.
    if (this.hasNews) await this.crew.deliver();
    this.untold = false;
    const news = this.modelInfo.provider === "agent" && !this.harnessed() ? unsaidNews(this.events()) : "";
    this.record({ type: "user.message", text: hookContext.length > 0 ? `${text}\n\n${hookContextBlock(hookContext)}` : text });
    if (isFirst) {
      log.setTitle(this.id, titleFrom(text));
      void this.writeTitle(text);
    }
    if (this.modelInfo.provider === "agent") return this.runAgentTurn(`${news ? `${news}\n\n` : ""}${hookContext.length > 0 ? `${text}\n\n${hookContextBlock(hookContext)}` : text}`, controller);

    this.repeats.clear();
    const maxSteps = this.opts.subagent ? Math.min(this.opts.maxSteps ?? SUBAGENT_STEPS, SUBAGENT_STEPS) : (this.opts.maxSteps ?? DEFAULT_MAX_STEPS);
    let retriedOverflow = false;
    let stopHookContinued = false;
    let reason: TurnEndReason = "done";
    try {
      for (let step = 1; ; step++) {
        if (step > maxSteps) {
          this.record({ type: "notice", level: "warning", text: `Stopped after ${maxSteps} steps. Say "continue" to carry on.` });
          reason = "step-limit";
          break;
        }
        if (this.budgetExceeded()) {
          reason = "budget";
          break;
        }
        await this.whilePaused(controller.signal);
        this.stepNo = step;
        await this.manageContext(controller.signal);
        if (controller.signal.aborted) {
          reason = "interrupted";
          break;
        }
        this.emit({ type: "turn.step", sessionId: this.id, step });
        const outcome = await this.step(controller.signal);
        if (outcome.calls.length > 0 && !controller.signal.aborted) await this.reportChecks(outcome.calls, controller.signal);
        if (controller.signal.aborted || outcome.halt) {
          reason = controller.signal.aborted ? "interrupted" : "repeated";
          break;
        }
        if (outcome.overflow && !retriedOverflow) {
          retriedOverflow = true;
          const ok = await this.compact({ trigger: "overflow", signal: controller.signal });
          if (ok) {
            step--;
            continue;
          }
        }
        if (outcome.stopReason === "error") {
          reason = "error";
          break;
        }
        if (this.hookStop !== undefined) {
          this.record({ type: "notice", level: "warning", text: `A hook stopped the turn: ${this.hookStop || "no reason given"}` });
          this.hookStop = undefined;
          reason = "hook";
          break;
        }
        if (outcome.calls.length === 0) {
          if (outcome.stopReason === "length") {
            this.record({ type: "notice", level: "warning", text: 'The reply hit the output limit. Say "continue" for the rest.' });
          }
          if (outcome.stopReason === "stop" && (await this.sendBack(controller.signal))) continue;
          // A Stop hook may send the model back to work, once per turn so it cannot loop forever.
          const stopEvent = this.opts.subagent ? "SubagentStop" : "Stop";
          if (outcome.stopReason === "stop" && this.hooks.has(stopEvent)) {
            const stopped = await this.hooks.run(stopEvent, this.hookPayload({ stopActive: stopHookContinued }), controller.signal);
            this.hookMessages(stopEvent, stopped);
            if (stopped.block && !stopHookContinued && !controller.signal.aborted) {
              stopHookContinued = true;
              this.record({ type: "user.message", text: hookFeedbackBlock(stopEvent, stopped.block) });
              continue;
            }
          }
          break;
        }
        await this.whilePaused(controller.signal);
        if (this.hasNews) await this.giveNews();
        // Steering: messages typed during this step go in before the next model call.
        for (const m of this.inbox.filter((x) => x.when === "steer")) {
          this.leave(m, "delivered");
          this.record({ type: "user.message", text: m.text, steer: true });
        }
      }
    } finally {
      if (controller.signal.aborted) reason = "interrupted";
      await this.closeRecord(controller.signal);
      this.noteWork();
      this.record({ type: "turn.ended", reason });
    }
  }

  // ── better code (Phase 12) ─────────────────────────────────────

  private projectFacts(): ProjectFacts {
    return (this.facts ??= this.opts.project?.facts() ?? detectProject(this.opts.cwd));
  }

  private profile() {
    const wanted = this.quality.profile ?? "off";
    return wanted === "off" ? undefined : profileFor(this.modelInfo, wanted);
  }

  /** What changed in the last turn that changed something, and how it was checked. */
  get lastProof(): TurnProof | undefined {
    const e = visibleEvents(this.events()).findLast((x) => x.type === "turn.proof");
    return e?.type === "turn.proof" ? e.proof : undefined;
  }

  /** `/receipt`: every file of the last change, every check, and what was done on the screen. `all`: of the whole session. */
  receipt(arg = ""): string {
    return receiptText(receiptOf(this.events(), { all: arg.trim() === "all" }));
  }

  /** `/project`: the project's commands; `arg` corrects one. */
  projectCommands(arg: string): { level: "info" | "success" | "warning"; text: string } {
    if (!this.opts.project) return { level: "info", text: factsNote(this.projectFacts()) ?? "Fry found no commands for tests or checks in this project." };
    this.facts = undefined;
    return projectCommand(this.opts.project, arg);
  }

  private createKeeper(): WorkKeeper {
    const store = this.opts.checkpoints;
    return new WorkKeeper({
      root: this.opts.cwd,
      settings: this.quality,
      facts: () => this.projectFacts(),
      profile: () => this.profile(),
      run: (command, signal, seconds) => this.runQuietly(command, signal, seconds),
      before: () => {
        const from = this.turnCheckpoint;
        if (!from || !store?.stat) return undefined;
        return { changes: () => store.stat!(from), text: async (path) => store.fileAt?.(from, path) };
      },
      patch: async () => (this.turnCheckpoint ? store?.patch?.(this.turnCheckpoint, 60_000) : undefined),
      review: (prompt, signal) => this.secondLook(prompt, signal),
      hasOracle: () => this.opts.agents?.some((a) => a.name === "oracle" && a.model !== undefined && this.opts.provider.resolveModel(a.model) !== undefined) ?? false,
      ...(this.opts.questions && !this.opts.subagent
        ? {
            askUser: async (question: string, options: string[], signal: AbortSignal) => {
              const answers = await this.ask({ questions: [{ question, options: options.map((label) => ({ label })) }] }, signal);
              const [first] = answers ?? [];
              return first?.text ?? (first?.choices?.[0] !== undefined ? options[first.choices[0]] : undefined);
            },
          }
        : {}),
      markGood: (still) => {
        const saved = this.checkpointChain.then(async () => {
          const id = await this.checkpoint("checks passed");
          if (id && (await still())) this.goodCheckpoint = id;
        });
        this.checkpointChain = saved.catch(() => {});
        return saved;
      },
      ...(store
        ? {
            backToGood: async (paths: readonly string[]) => {
              await this.checkpointChain;
              const good = this.goodCheckpoint;
              if (!good || !store.stat || !store.fileAt) return undefined;
              // Only what the tools changed: the user may have worked in the same folder meanwhile.
              const mine = new Set(paths);
              const changed = (await store.stat(good)).filter((f) => mine.has(f.path));
              await this.checkpoint("before going back");
              for (const f of changed) {
                const file = join(this.opts.cwd, f.path);
                const text = f.status === "added" ? undefined : await store.fileAt(good, f.path);
                if (f.status === "added") rmSync(file, { force: true });
                else if (text !== undefined) {
                  mkdirSync(dirname(file), { recursive: true });
                  writeFileSync(file, text);
                }
              }
              return changed.length > 0 ? `these files are back as they were when the checks last passed: ${changed.map((f) => f.path).join(", ")}` : "your files have not changed since the checks last passed";
            },
          }
        : {}),
    });
  }

  /**
   * Run a check of Fry's own: judged like the model's command, and not at all when that would ask.
   * It runs beside the model's work, so it has a shell of its own.
   */
  private async runQuietly(command: string, signal: AbortSignal, seconds: number): Promise<{ output: string; exitCode: number | null } | undefined> {
    const bash = this.toolsByName.get("bash");
    // A container or another computer is synced around each command: not something to do on the side.
    if (!bash || this.state.exec) return undefined;
    const input: PermissionInput = { tool: "bash", kind: "exec", subject: command, paths: [], root: this.opts.cwd, ...(this.sandboxActive() ? { sandboxed: true } : {}) };
    if (checkPermission(input, this.permissionMode, this.effectiveRules()).decision !== "allow") return undefined;
    // A hook that has a say in the model's commands has it here too. One that asks or refuses leaves the check out.
    if (this.hooks.has("PreToolUse")) {
      const hook = await this.hooks.run("PreToolUse", this.hookPayload({ tool: { name: "bash", args: { command } } }), signal).catch(() => ({ decision: "deny" as const }));
      if (hook.decision && hook.decision !== "allow") return undefined;
    }
    if (signal.aborted) return undefined;
    try {
      const out = await bash.execute({ command, timeout: seconds }, { state: { ...this.state, shellCwd: this.opts.cwd, detachable: new Map(), jobs: new Map() }, callId: `check-${randomUUID().slice(0, 8)}`, signal, progress: () => {} });
      return { output: this.redactor.redact(out.content), exitCode: typeof out.details?.exitCode === "number" ? out.details.exitCode : null };
    } catch {
      return undefined;
    }
  }

  /** Tell the keeper what a call did. Returns a note for the model, when it goes in circles. */
  private async watch(callId: string, name: string, args: Record<string, unknown>, paths: string[], out: ToolOutput, signal: AbortSignal): Promise<string | undefined> {
    if ((name === "edit" || name === "write") && !out.isError) return this.keeper.changed(paths, signal);
    if (name === "bash") {
      const d = out.details;
      if (d?.background && typeof d.jobId === "string") this.keeper.commandMoved(callId, d.jobId);
      if (d?.background || d?.interrupted) return undefined;
      return this.keeper.command(callId, String(args.command ?? ""), out.content, typeof d?.exitCode === "number" ? d.exitCode : null, signal);
    }
    if (name === "page" && out.details) {
      const d = out.details as { url?: string; ok?: boolean; local?: boolean; proves?: boolean };
      if (d.local && d.proves) this.keeper.page(callId, `page ${d.url ?? ""}`, d.ok === true);
      return undefined;
    }
    if (!out.isError && (name === "read" || name === "grep" || name === "glob" || name === "web_fetch")) this.keeper.looked(`${name}:${stableJson(args)}`, name === "read" ? paths[0] : undefined);
    return undefined;
  }

  /** After a step: what the quick checks found, and a word when nothing moves. */
  private async reportChecks(calls: readonly ToolCallPart[], signal: AbortSignal): Promise<void> {
    const changed = calls.some((c) => c.name === "edit" || c.name === "write");
    const news = await this.keeper.news(changed ? 2000 : 0);
    if (news && !signal.aborted) this.record({ type: "check.report", text: news });
    const stuck = await this.keeper.step(signal);
    if (stuck && !signal.aborted) this.record({ type: "work.returned", reason: "stuck", text: stuck });
  }

  /** The model wants to end the turn: send it back when its work is not proven. Returns what it was told. */
  private async sendBack(signal: AbortSignal): Promise<string | undefined> {
    if (this.permissionMode === "plan" || this.opts.subagent) return undefined;
    const reply = this.events().findLast((e) => e.type === "assistant.message");
    const text = reply?.type === "assistant.message" ? reply.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("") : "";
    const back = await this.keeper.review(text, signal).catch(() => undefined);
    // A message from the user is worth more than a reminder: it goes first.
    if (!back || signal.aborted || this.inbox.some((m) => m.when === "steer")) return undefined;
    this.record({ type: "work.returned", ...back });
    return back.text;
  }

  private async closeRecord(signal: AbortSignal): Promise<void> {
    await this.checkpointChain.catch(() => {});
    const proof = await this.keeper.end(signal).catch(() => undefined);
    if (!proof) return;
    const line = proofLine(proof);
    this.record({ type: "turn.proof", proof, ...(line ? { line } : {}) });
  }

  /** A reviewer that sees the request and the diff only. */
  private async secondLook(prompt: string, signal: AbortSignal): Promise<{ text: string; usage: Usage } | undefined> {
    const reviewer: AgentDefinition = {
      name: "reviewer",
      description: "",
      prompt: REVIEWER_PROMPT,
      tools: ["read", "grep", "glob", "bash"],
      mode: "plan",
      ...(this.opts.reviewerModel ? { model: modelRef(this.opts.reviewerModel) } : {}),
      source: { scope: "builtin", origin: "builtin", file: "" },
    };
    const callId = `review-${randomUUID().slice(0, 8)}`;
    this.runningCalls.set(callId, { title: "A second look at the change", since: Date.now() });
    try {
      const { id, ended } = this.crew.start({ agent: "reviewer", description: "Review the change", prompt, fork: false, wait: true, own: reviewer });
      const stop = () => void this.crew.stop(id);
      signal.addEventListener("abort", stop, { once: true });
      const result = await ended.finally(() => signal.removeEventListener("abort", stop));
      this.record({ type: "work.reviewed", childId: result.childId, usage: result.usage });
      return result.end.status === "done" ? { text: result.end.report, usage: result.usage } : undefined;
    } catch {
      return undefined;
    } finally {
      this.runningCalls.delete(callId);
    }
  }

  private async step(signal: AbortSignal): Promise<StepOutcome> {
    const { log, provider } = this.opts;
    const model = this.modelInfo;
    const ref = modelRef(model);
    const scheduler = new Scheduler();
    const outcomes = new Map<string, Promise<CallOutcome>>();
    const started = performance.now();
    let firstTokenMs: number | undefined;
    let thinkingStart: number | undefined;
    let thinkingMs: number | undefined;
    this.emit({ type: "assistant.started", sessionId: this.id, model: ref, ts: Date.now() });

    let result: StreamResult | undefined;
    const partial: Part[] = [];
    try {
      const stream = provider.stream({
        model,
        system: this.systemText,
        messages: this.withImages(conversationFor(log, this.id, this.opts.cwd)),
        tools: this.schemas,
        sessionId: this.id,
        ...(this.opts.effort ? { effort: this.opts.effort } : {}),
        ...(this.opts.cacheRetention ? { cacheRetention: this.opts.cacheRetention } : {}),
        signal,
      });
      for await (const event of stream) {
        if (event.type === "done") {
          result = event.result;
          break;
        }
        if (event.type === "switch") {
          // A fallback model or another key took over before any output (Phase 4 §3).
          this.record(event.event);
          continue;
        }
        if (event.type === "toolcall.start") {
          this.emit({ type: "tool.pending", sessionId: this.id, callId: event.id, name: event.name });
          continue;
        }
        if (event.type === "toolcall") {
          // Start at once: the model may still be writing the rest of its reply.
          if (!outcomes.has(event.call.id)) outcomes.set(event.call.id, this.startCall(event.call, scheduler, signal));
          partial.push(event.call);
          continue;
        }
        const now = performance.now();
        firstTokenMs ??= Math.round(now - started);
        if (event.type === "thinking") thinkingStart ??= now;
        else if (thinkingStart !== undefined) thinkingMs ??= Math.round(now - thinkingStart);
        appendDelta(partial, event.type, event.delta);
        this.emit({ type: "assistant.delta", sessionId: this.id, kind: event.type, text: event.delta });
      }
    } catch (error) {
      result = {
        parts: partial,
        usage: ZERO_USAGE,
        stopReason: signal.aborted ? "aborted" : "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    result ??= {
      parts: partial,
      usage: ZERO_USAGE,
      stopReason: signal.aborted ? "aborted" : "error",
      ...(signal.aborted ? {} : { error: "The model stream ended without a result." }),
    };

    // A call that started must be in the log, or its effects would be invisible to the model.
    const logged = new Set(result.parts.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])));
    const parts = [...result.parts];
    for (const p of partial) if (p.type === "toolCall" && !logged.has(p.id)) parts.push(p);

    this.record({
      type: "assistant.message",
      model: result.model ? modelRef(result.model) : ref,
      parts,
      ...(result.native && parts.length === result.parts.length ? { native: result.native } : {}),
      usage: result.usage,
      stopReason: result.stopReason,
      ...(result.error ? { error: result.error } : {}),
      durationMs: Math.round(performance.now() - started),
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      ...(thinkingStart !== undefined ? { thinkingMs: thinkingMs ?? Math.round(performance.now() - thinkingStart) } : {}),
      request: requestFingerprint(this.systemText, this.schemas),
    });

    // Commit results in the order the model made the calls.
    const calls = parts.filter((p): p is ToolCallPart => p.type === "toolCall");
    let halt = false;
    for (const call of calls) {
      const pending = outcomes.get(call.id) ?? this.startCall(call, scheduler, signal);
      const outcome = await pending;
      // Routine calls the mode allows are not worth an audit entry; denials, rules and people are.
      if (outcome.decision?.review && !outcome.decision.interrupted) {
        this.record({ type: "permission.reviewed", callId: call.id, name: call.name, ...outcome.decision.review });
      }
      if (outcome.decision && !outcome.decision.interrupted && !(outcome.decision.allow && outcome.decision.by === "mode")) {
        const d = outcome.decision;
        this.record({
          type: "permission.decided",
          callId: call.id,
          name: call.name,
          decision: d.allow ? "allow" : "deny",
          by: d.by,
          ...(d.rule ? { rule: d.rule } : {}),
          ...(d.feedback ? { feedback: d.feedback } : {}),
        });
        if (!d.allow && d.by === "user") this.noteRefusal(call.name, call.args, d.feedback);
      }
      let content = outcome.content;
      const key = `${call.name}:${stableJson(call.args)}`;
      const count = (this.repeats.get(key) ?? 0) + 1;
      this.repeats.set(key, count);
      if (count >= HALT_AT) halt = true;
      else if (count >= NUDGE_AT) {
        content += `\n\n[Note: this is call number ${count} with exactly these arguments in this turn. Try a different approach.]`;
      }
      if (outcome.images?.length) {
        this.keepImages(call.id, outcome.images);
        content += `\n\n${outcome.images.map((i) => `[screen image${i.width && i.height ? ` ${i.width}×${i.height}` : ""} sent to the model; not kept]`).join("\n")}`;
      }
      this.record({
        type: "tool.result",
        callId: call.id,
        name: call.name,
        content,
        ...(outcome.details ? { details: outcome.details } : {}),
        isError: outcome.isError,
        durationMs: outcome.durationMs,
      });
    }
    await scheduler.idle();
    if (halt) {
      this.record({ type: "notice", level: "warning", text: "Stopped: the same tool call was repeated six times. Try rephrasing the request." });
    }
    if (calls.some((c) => c.name === "write" || c.name === "edit" || c.name === "bash" || (c.name === "task" && c.args.agent === "general"))) {
      // Snapshot in the background; the next turn waits for it before its own.
      this.checkpointChain = this.checkpointChain.then(() => this.checkpoint("after step"));
    }
    const overflow = result.stopReason === "error" && calls.length === 0 && OVERFLOW.test(result.error ?? "");
    return { calls, stopReason: result.stopReason, halt, overflow };
  }

  /** Validate, check permission, and schedule one tool call. Never rejects. */
  private startCall(call: ToolCallPart, scheduler: Scheduler, signal: AbortSignal, quiet = false): Promise<CallOutcome> {
    // An agent's call already has its own card: `quiet` draws no second one.
    if (!quiet) this.emit({ type: "tool.started", sessionId: this.id, call, ts: Date.now() });
    const fail = (content: string): Promise<CallOutcome> => Promise.resolve({ content, details: { failure: "fix-arguments" }, isError: true, durationMs: 0 });

    const tool = this.toolsByName.get(call.name);
    if (!tool) return fail(`There is no tool called "${call.name}". Available tools: ${this.toolNames.join(", ")}.`);
    if (call.argsError) return fail(`The arguments for ${tool.name} were not valid JSON (${call.argsError}). Send the call again with a valid JSON object.`);
    let args = coerceArgs(tool.parameters, call.args);
    const problem = validateArgs(tool.parameters, args);
    if (problem) return fail(`Invalid arguments for ${tool.name}: ${problem}.`);
    let action: ReturnType<AnyTool["describe"]>;
    try {
      action = tool.describe(args, this.state);
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    // An MCP tool marked read-only is judged as a read; the OS sandbox does not contain MCP servers.
    const isMcp = tool.name === "mcp_call";
    const input: PermissionInput = {
      tool: tool.name,
      kind: action.permission ?? (isMcp ? (action.schedule ?? tool.kind) : tool.kind),
      subject: action.subject,
      paths: action.paths,
      root: this.opts.cwd,
      ...(action.gate ? { gate: action.gate } : {}),
      ...(tool.kind === "exec" && !isMcp && !action.permission
        ? this.state.exec
          ? this.state.exec.sandboxed() ? { sandboxed: true } : {}
          : this.sandboxActive() ? (action.escapesSandbox ? { escapesSandbox: true } : { sandboxed: true }) : {}
        : {}),
    };
    const checked = checkPermission(input, this.permissionMode, this.effectiveRules());
    const fromVerdict = (verdict: typeof checked): Promise<Decision> =>
      verdict.decision === "ask"
        ? verdict.reviewable
          ? this.guarded(tool.name, action.title, input, () => tool.preview?.(args, this.state), signal, (note) => this.requestApproval(call, tool, args, action, input, signal, note))
          : this.requestApproval(call, tool, args, action, input, signal)
        : Promise.resolve({
            allow: verdict.decision === "allow",
            by: verdict.by,
            ...(verdict.rule ? { rule: verdict.rule } : {}),
            ...(verdict.reason ? { reason: verdict.reason } : {}),
          });
    // A PreToolUse hook adjusts the check's answer, but never loosens a denial (floor, deny rule, plan mode).
    const gate: Promise<Decision> =
      checked.decision === "deny" || !this.hooks.has("PreToolUse")
        ? fromVerdict(checked)
        : this.beforeToolHooks(tool.name, args, signal).then((hook): Promise<Decision> => {
            this.hookMessages("PreToolUse", hook);
            if (hook.stop !== undefined) this.hookStop = hook.stop;
            if (hook.decision === "deny") return Promise.resolve({ allow: false, by: "hook", reason: hook.reason ? `A hook blocked this call: ${hook.reason}` : "A hook blocked this call." });
            if (hook.decision === "ask") return fromVerdict({ decision: "ask", by: "mode" });
            if (hook.decision === "allow" && checked.decision === "ask") return Promise.resolve({ allow: true, by: "hook" });
            return fromVerdict(checked);
          });

    return scheduler
      .schedule(action.schedule ?? tool.kind, action.paths, async (): Promise<CallOutcome> => {
        const decision = await gate;
        await this.whilePaused(signal);
        if (decision.interrupted || signal.aborted) {
          return { content: "Interrupted by the user before this ran.", isError: true, durationMs: 0, decision };
        }
        if (!decision.allow) return { content: denialText(decision), details: { failure: "refused" }, isError: true, durationMs: 0, decision };
        let changed = "";
        if (decision.command && tool.name === "bash" && decision.command !== args.command) {
          args = { ...args, command: decision.command };
          changed = `The user changed the command before allowing it. What ran: ${decision.command}\n\n`;
          // What nobody may do stays refused, also when the user typed it here.
          const again = checkPermission({ ...input, subject: decision.command }, this.permissionMode, this.effectiveRules());
          if (again.decision === "deny") return { content: `${changed}${denialText({ allow: false, by: again.by, ...(again.reason ? { reason: again.reason } : {}) })}`, isError: true, durationMs: 0, decision };
        }
        const t0 = performance.now();
        this.executing++;
        this.runningCalls.set(call.id, { title: action.title, since: Date.now() });
        try {
          if (tool.name === "edit" || tool.name === "write") await this.keeper.beforeChange(action.paths);
          else if (tool.name === "page") await this.keeper.pageOpens(call.id);
          else if (tool.name === "bash") await this.keeper.commandStarts(call.id, String(args.command ?? ""));
          const out = await tool.execute(args, {
            state: this.state,
            callId: call.id,
            signal,
            progress: (text) => this.emit({ type: "tool.progress", sessionId: this.id, callId: call.id, text }),
          });
          const circles = await this.watch(call.id, tool.name, args, action.paths, out, signal);
          const feedback = [circles, await this.postToolHooks(tool.name, args, out, signal)].filter(Boolean).join("\n\n");
          return {
            content: this.redactor.redact(`${changed}${feedback ? `${out.content}\n\n${feedback}` : out.content}`),
            ...(out.details ? { details: out.details } : {}),
            ...(out.images?.length ? { images: out.images } : {}),
            isError: out.isError ?? false,
            durationMs: Math.round(performance.now() - t0),
            decision,
          };
        } catch (error) {
          const message = error instanceof ToolError ? error.message : `${tool.name} failed: ${error instanceof Error ? error.message : String(error)}`;
          return {
            content: this.redactor.redact(message),
            ...(error instanceof ToolError && (error.details || error.kind) ? { details: { ...error.details, ...(error.kind ? { failure: error.kind } : {}) } } : {}),
            isError: true,
            durationMs: Math.round(performance.now() - t0),
            decision,
          };
        } finally {
          this.executing--;
          this.runningCalls.delete(call.id);
        }
      })
      .catch((error: unknown) => ({ content: `Internal error: ${String(error)}`, isError: true, durationMs: 0 }));
  }

  /** Keep a result's images for the next requests; only the latest few, to bound memory and cost. */
  private keepImages(callId: string, images: ToolImage[]): void {
    this.images.set(callId, images);
    while (this.images.size > KEPT_IMAGE_RESULTS) this.images.delete(this.images.keys().next().value!);
  }

  /** Add the kept images back to their tool results in a request. */
  private withImages(messages: ConversationMessage[]): ConversationMessage[] {
    if (this.images.size === 0) return messages;
    return messages.map((m) => (m.role === "tool" && this.images.has(m.callId) ? { ...m, images: this.images.get(m.callId)! } : m));
  }

  /**
   * PreToolUse hooks. One that guards files by name knows only calls with one file, so it sees an
   * edit of several places as that many edits; the strictest answer holds for all of them.
   */
  private async beforeToolHooks(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<HookOutcome> {
    const calls = name === "edit" ? singleEdits(args) : [args];
    const all: HookOutcome[] = [];
    for (const one of calls) {
      const out = await this.hooks.run("PreToolUse", this.hookPayload({ tool: { name, args: one } }), signal);
      if (out.decision === "deny" || out.stop !== undefined) return out;
      all.push(out);
    }
    // "allow" counts only when every one of them was allowed.
    return all.find((o) => o.decision === "ask") ?? all.find((o) => o.decision !== "allow") ?? all[0]!;
  }

  /** PostToolUse hooks: their feedback is appended to the result, so the log holds what the model saw. */
  private async postToolHooks(name: string, args: Record<string, unknown>, out: ToolOutput, signal: AbortSignal): Promise<string | undefined> {
    if (!this.hooks.has("PostToolUse")) return undefined;
    const result = { content: out.content, isError: out.isError ?? false, ...(out.details ? { details: out.details } : {}) };
    // A formatter wants each file once.
    const calls = name === "edit" ? [...new Map(singleEdits(args).map((a) => [a.path, a])).values()] : [args];
    const notes: string[] = [];
    for (const one of calls) {
      const hook = await this.hooks.run("PostToolUse", this.hookPayload({ tool: { name, args: one, result } }), signal);
      this.hookMessages("PostToolUse", hook);
      if (hook.stop !== undefined) this.hookStop = hook.stop;
      notes.push(...[hook.block, hook.context].filter((t): t is string => Boolean(t?.trim())));
    }
    return notes.length > 0 ? notes.map((t) => `[hook] ${t.trim()}`).join("\n") : undefined;
  }

  /** The guardian's model, or undefined when auto mode has nobody to ask but the user. */
  private guardianModel(): ModelInfo | undefined {
    const model = this.opts.guardianModel ?? this.opts.smallModel ?? this.modelInfo;
    return model.provider === "agent" ? undefined : model;
  }

  /**
   * Auto mode (Phase 6 §2): the guardian reviews a call that would otherwise ask. Allow and
   * deny settle it; "ask", a failure, or too many blocks in a row go to the user via `ask`.
   */
  private async guarded(
    name: string,
    title: string,
    input: PermissionInput,
    preview: () => Promise<string | undefined> | string | undefined,
    signal: AbortSignal,
    ask: (note?: string) => Promise<Decision>,
  ): Promise<Decision> {
    const model = this.guardianModel();
    if (!model) return ask();
    let detail: string | undefined;
    try {
      detail = (await preview()) ?? undefined;
    } catch {
      detail = undefined;
    }
    // What the guardian reads goes through the same redaction as tool output.
    if (detail) detail = this.redactor.redact(detail);
    // The memo remembers the whole action: an agent's command, a write's content, a fetch's URL.
    const key = createHash("sha256").update([name, title, input.subject, input.command ?? "", ...input.paths, detail ?? ""].join("\u0000")).digest("hex");
    const base = { model: modelRef(model), ms: 0, risk: "low" as const };
    if (this.guardianMemo.has(key)) {
      return { allow: true, by: "guardian", reason: "allowed by the guardian earlier in this session", review: { ...base, decision: "allow", reason: "allowed earlier in this session", skipped: "memo" } };
    }
    if (this.guardianBlocks >= GUARDIAN_MAX_BLOCKS) {
      if (!this.guardianBlockNotice) {
        this.guardianBlockNotice = true;
        this.record({ type: "notice", level: "warning", text: `The guardian blocked ${GUARDIAN_MAX_BLOCKS} actions in a row, so Fry asks you instead for the rest of this turn.` });
      }
      const decision = await ask();
      return { ...decision, review: { ...base, risk: "medium", decision: "ask", reason: `${GUARDIAN_MAX_BLOCKS} blocks in a row`, skipped: "blocks" } };
    }
    const outside = input.paths.some((p) => !isInside(input.root, p));
    const result = await new Guardian(this.opts.provider, model).review(
      { tool: name, title, input, ...(detail ? { detail } : {}), flagged: flaggedBecause(input, outside) },
      this.guardianContext(),
      this.id,
      signal,
    );
    if (signal.aborted) return { allow: false, by: "user", interrupted: true };
    const review: NonNullable<Decision["review"]> = {
      decision: result.decision,
      reason: result.reason,
      risk: result.risk,
      model: result.model,
      ms: result.ms,
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.error ? { error: result.error } : {}),
    };
    if (result.decision === "allow") {
      this.guardianBlocks = 0;
      this.guardianMemo.add(key);
      return { allow: true, by: "guardian", reason: result.reason, review };
    }
    if (result.decision === "deny") {
      this.guardianBlocks++;
      return { allow: false, by: "guardian", reason: `The guardian blocked this: ${result.reason} Do something else, or ask the user.`, review };
    }
    const decision = await ask(result.error ? `The guardian could not decide (${result.error}).` : `The guardian is unsure: ${result.reason}`);
    return { ...decision, review };
  }

  /** What the guardian is told about the user's request: the last user messages and the todo list. */
  private guardianContext(): GuardianContext {
    // A subagent's "user" messages are its parent's words: the guardian sees the real user's.
    if (this.opts.guardianParent) return this.opts.guardianParent(this.firstPrompt());
    const userMessages = visibleEvents(this.events())
      .flatMap((e) => (e.type === "user.message" ? [e.text] : []))
      .slice(-3);
    return { userMessages, ...(this.state.todos.length ? { todos: this.state.todos.map((t) => ({ content: t.content, status: t.status })) } : {}) };
  }

  private async requestApproval(
    call: ToolCallPart,
    tool: AnyTool,
    args: Record<string, unknown>,
    action: ReturnType<AnyTool["describe"]>,
    input: PermissionInput,
    signal: AbortSignal,
    note?: string,
  ): Promise<Decision> {
    let detail: string | undefined;
    try {
      detail = await tool.preview?.(args, this.state);
    } catch {
      detail = undefined;
    }
    if (signal.aborted) return { allow: false, by: "user", interrupted: true };
    const request: PermissionRequest = {
      callId: call.id,
      tool: tool.name,
      title: action.title,
      ...(detail ? { detail } : {}),
      suggestedRule: suggestRule(tool.name, tool.kind, action.subject, action.paths.map((p) => displayPath(this.opts.cwd, p))),
      ...(note ? { review: note } : {}),
      ...(action.gate ? { gate: action.gate } : {}),
      undo: this.undoText(tool, action),
    };
    return new Promise<Decision>((resolve) => {
      const onAbort = () => this.settleApproval(call.id, { allow: false, by: "user", interrupted: true });
      this.approvals.set(call.id, {
        request,
        input,
        args: call.args,
        resolve: (d) => {
          signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.emit({ type: "permission.requested", sessionId: this.id, request });
      if (this.hooks.has("Notification")) {
        void this.hooks.run("Notification", this.hookPayload({ message: `Fry needs your permission: ${request.title}` })).catch(() => {});
      }
    });
  }

  /** What /undo could do about this action. */
  private undoText(tool: AnyTool, action: ReturnType<AnyTool["describe"]>): string {
    if (action.gate) return "This cannot be undone.";
    const inside = action.paths.every((p) => isInside(this.opts.cwd, p));
    if (!this.opts.checkpoints || this.state.exec) return "Fry cannot undo this.";
    if (tool.name === "edit" || tool.name === "write") return inside ? "/undo can take this back." : "This is outside the project folder, so /undo cannot take it back.";
    return "/undo can bring back files in this folder; nothing else this does.";
  }

  private settleApproval(callId: string, decision: Decision): void {
    const entry = this.approvals.get(callId);
    if (!entry) return;
    this.approvals.delete(callId);
    entry.resolve(decision);
    this.emit({ type: "permission.resolved", sessionId: this.id, callId });
  }

  // ── context management ─────────────────────────────────────────

  private fixedTokens(): number {
    return estimateTextTokens(this.systemText) + estimateTextTokens(JSON.stringify(this.schemas));
  }

  /** Tokens the next request will hold, by the same rules the thresholds use. */
  contextTokens(): number {
    return contextSize(this.events(), this.fixedTokens(), this.opts.cwd);
  }

  private compactionCount(): number {
    return visibleEvents(this.events()).filter((e) => e.type === "context.compacted").length;
  }

  /** Before each model call: prune, start a background summary, compact or hand off, cheapest first. */
  private async manageContext(signal: AbortSignal): Promise<void> {
    const settings = this.settings;
    const usable = usableWindow(this.modelInfo);
    const events = this.events();
    const size = contextSize(events, this.fixedTokens(), this.opts.cwd);

    if (size >= settings.compactAt * usable) {
      // Hand off after repeated compactions, or when the last one left the window nearly full:
      // another summary of a summary would free little and lose more.
      const lastCompaction = visibleEvents(events).findLast((e) => e.type === "context.compacted");
      const ineffective = lastCompaction?.type === "context.compacted" && lastCompaction.tokensAfter >= settings.pruneAt * usable;
      if (!this.opts.subagent && (this.compactionCount() >= settings.handoffAfter || ineffective)) await this.handoff("auto", signal);
      else await this.compact({ trigger: "auto", signal });
      return;
    }
    if (size >= settings.pruneAt * usable) {
      const cold = cacheIsCold(events, Date.now(), this.opts.cacheRetention);
      const plan = planPrune(events, settings);
      if (plan.callIds.length > 0 && (plan.freedTokens >= settings.pruneMinTokens || cold)) {
        this.record({ type: "context.pruned", callIds: plan.callIds, freedTokens: plan.freedTokens, reason: cold ? "cold-cache" : "threshold" });
        this.record({ type: "notice", level: "info", text: `Cleared ${formatK(plan.freedTokens)} tokens of old tool output to save context.` });
      }
    }
    if (size >= settings.precomputeAt * usable && !this.precompute) this.startPrecompute();
  }

  private summaryModel(): ModelInfo {
    if (this.opts.summariserModel) return this.opts.summariserModel;
    return this.settings.summaryModel === "small" && this.opts.smallModel ? this.opts.smallModel : this.modelInfo;
  }

  private summarise(kind: "compaction" | "handoff", signal?: AbortSignal, focus?: string): Promise<SummaryResult> {
    return writeSummary({
      provider: this.opts.provider,
      model: this.summaryModel(),
      system: this.systemText,
      tools: this.schemas,
      messages: conversationFor(this.opts.log, this.id, this.opts.cwd),
      sessionId: this.id,
      kind,
      ...(focus ? { focus } : {}),
      ...(this.opts.effort ? { effort: this.opts.effort } : {}),
      ...(this.opts.cacheRetention ? { cacheRetention: this.opts.cacheRetention } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** Write the summary in the background while work goes on, so compaction is instant when it comes. */
  private startPrecompute(): void {
    const controller = new AbortController();
    const uptoSeq = this.events().at(-1)?.seq ?? 0;
    const promise = this.summarise("compaction", controller.signal).catch(
      (e: unknown): SummaryResult => ({ summary: "", usage: ZERO_USAGE, durationMs: 0, error: String(e) }),
    );
    this.precompute = { sessionId: this.id, uptoSeq, promise, controller };
  }

  /**
   * Replace the older part of the conversation with a summary, keeping recent messages
   * verbatim and re-reading the working set. Returns false if no summary could be made.
   */
  async compact(opts: { trigger: CompactionTrigger; signal?: AbortSignal; focus?: string } = { trigger: "manual" }): Promise<boolean> {
    const { log, cwd } = this.opts;
    const events = this.events();
    const usable = usableWindow(this.modelInfo);
    const tokensBefore = contextSize(events, this.fixedTokens(), cwd);
    if (this.hooks.has("PreCompact")) {
      this.hookMessages("PreCompact", await this.hooks.run("PreCompact", this.hookPayload({ source: opts.trigger === "manual" ? "manual" : "auto" }), opts.signal));
    }
    this.emit({ type: "context.working", sessionId: this.id, what: "compacting" });

    let summary: SummaryResult | undefined;
    let firstKeptSeq: number | undefined;
    let precomputed = false;
    const pre = this.precompute;
    this.precompute = undefined;
    if (pre && pre.sessionId === this.id && !opts.focus) {
      const rewritten = events.some((e) => e.seq > pre.uptoSeq && (e.type === "context.pruned" || e.type === "context.compacted" || e.type === "conversation.rewound" || e.type === "conversation.restored"));
      const tail = events.filter((e) => e.seq > pre.uptoSeq);
      const tailTokens = estimateConversationTokens(conversationFor({ events: () => tail }, this.id, cwd));
      const result = rewritten ? undefined : await pre.promise;
      if (result && !result.error && tailTokens < usable * 0.5) {
        summary = result;
        firstKeptSeq = pre.uptoSeq + 1;
        precomputed = true;
      }
    } else {
      pre?.controller.abort();
    }
    if (!summary) {
      for (let attempt = 0; attempt < 2 && !summary; attempt++) {
        const result = await this.summarise("compaction", opts.signal, opts.focus);
        if (!result.error) summary = result;
        else if (opts.signal?.aborted) return false;
      }
      firstKeptSeq = chooseKeptTail(events, keepTailBudget(usable, this.settings), cwd);
    }
    if (!summary || firstKeptSeq === undefined) {
      const plan = planPrune(events, this.settings, false);
      if (plan.callIds.length > 0) this.record({ type: "context.pruned", callIds: plan.callIds, freedTokens: plan.freedTokens, reason: "fallback" });
      this.record({ type: "notice", level: "error", text: "Could not summarise the conversation, so old tool output was cleared instead. Consider /handoff or /new." });
      return false;
    }

    const restored = buildRestoreSet({
      events: visibleEvents(events),
      root: cwd,
      instructions: this.latestInstructions(events),
      snapshot: this.snapshotNow(),
      todos: [...this.state.todos],
      ...approvedPlan(events),
      keptFromSeq: firstKeptSeq,
      filesBudget: restoreBudget(usable),
    });
    const data = {
      type: "context.compacted" as const,
      summary: summary.summary,
      firstKeptSeq,
      restored,
      trigger: opts.trigger,
      tokensBefore,
      tokensAfter: 0,
      model: modelRef(this.summaryModel()),
      usage: summary.usage,
      durationMs: summary.durationMs,
      ...(precomputed ? { precomputed } : {}),
    };
    // Measure the result before logging it, so the event says what it achieved.
    const last = events.at(-1);
    const probe = { ...data, sessionId: this.id, seq: (last?.seq ?? 0) + 1, ts: Date.now() } as LoggedEvent;
    const after = contextSize([...events, probe], this.fixedTokens(), cwd);
    this.record({ ...data, tokensAfter: after });
    for (const f of restored.files) this.state.files.mark(resolvePathIn(cwd, f.path));
    void log;
    this.record({ type: "notice", level: "info", text: `Compacted the conversation: about ${formatK(tokensBefore)} → ${formatK(after)} tokens${precomputed ? " (summary written in the background)" : ""}.` });
    return true;
  }

  /**
   * Continue in a fresh, linked session seeded with a reference brief. The running turn
   * carries on under the new id; the old session is kept and can be resumed.
   */
  async handoff(reason: "auto" | "manual" = "manual", signal?: AbortSignal): Promise<string | undefined> {
    const { log, cwd } = this.opts;
    this.emit({ type: "context.working", sessionId: this.id, what: "handing off" });
    this.precompute?.controller.abort();
    this.precompute = undefined;
    let summary: SummaryResult | undefined;
    for (let attempt = 0; attempt < 2 && !summary; attempt++) {
      const result = await this.summarise("handoff", signal);
      if (!result.error) summary = result;
      else if (signal?.aborted) return undefined;
    }
    if (!summary) {
      this.record({ type: "notice", level: "error", text: "Could not write a handoff brief; staying in this session." });
      return undefined;
    }
    const events = visibleEvents(this.events());
    const files = recentFiles(events, cwd).map((f) => ({ path: displayPathIn(cwd, f.path), changed: f.changed }));
    const spills = [...new Set(events.flatMap((e) => (e.type === "tool.result" ? [...e.content.matchAll(/Full output: (\S+?) —/g)].map((m) => m[1]!) : [])))].filter((p) => existsSync(p));
    const restored = buildRestoreSet({
      events,
      root: cwd,
      instructions: this.latestInstructions(events),
      snapshot: {},
      todos: [...this.state.todos],
      ...approvedPlan(events),
      keptFromSeq: Number.POSITIVE_INFINITY,
      filesBudget: restoreBudget(usableWindow(this.modelInfo)),
    });
    const parentId = this.id;
    const ref = modelRef(this.modelInfo);
    const childId = log.createSession({ cwd, model: ref, parentId });
    log.append(childId, { type: "session.started", cwd, model: ref, version: this.opts.version, parentId, kind: "handoff" });
    if (this.permissionMode !== "ask") log.append(childId, { type: "mode.changed", mode: this.permissionMode });
    log.append(childId, { type: "context.handoff", parentId, summary: summary.summary, restored, files, spills, reason, usage: summary.usage });
    const title = log.getSession(parentId)?.title;
    if (title) log.setTitle(childId, title.endsWith("(cont.)") ? title : `${title} (cont.)`);
    this.record({ type: "session.handoff", childId, reason });
    for (const m of this.inbox) this.record({ type: "inbox.removed", id: m.id, reason: "moved" });
    this.crew.move(() => {
      this.currentId = childId;
      this.lease(childId);
    });
    for (const m of this.inbox) this.record({ type: "inbox.added", ...m });
    this.opts.provider.closeSession?.(parentId);
    for (const f of restored.files) this.state.files.mark(resolvePathIn(cwd, f.path));
    this.emit({ type: "session.switched", sessionId: childId, from: parentId, to: childId });
    this.record({ type: "notice", level: "info", text: `Continued in a new session (${childId}); the previous one (${parentId}) is kept and searchable.` });
    return childId;
  }

  /** Go back to the session this one was handed off from. */
  undoHandoff(): string | undefined {
    if (this.busy) return undefined;
    const start = this.events().find((e) => e.type === "context.handoff");
    if (start?.type !== "context.handoff") return undefined;
    const from = this.id;
    this.currentId = start.parentId;
    this.lease(start.parentId);
    this.emit({ type: "session.switched", sessionId: this.id, from, to: this.id });
    this.record({ type: "notice", level: "info", text: `Returned from ${from} to this session.` });
    return this.id;
  }

  /** What fills the context window now. */
  contextReport(): ContextReport {
    const events = this.events();
    const usable = usableWindow(this.modelInfo);
    const size = contextSize(events, this.fixedTokens(), this.opts.cwd);
    const conversation = { user: 0, assistant: 0, tool: 0 };
    for (const m of conversationFor(this.opts.log, this.id, this.opts.cwd)) conversation[m.role] += estimateConversationTokens([m]);
    return {
      usable,
      size,
      system: estimateTextTokens(this.systemText),
      tools: estimateTextTokens(JSON.stringify(this.schemas)),
      conversation,
      free: Math.max(usable - size, 0),
      compactions: this.compactionCount(),
      prunedResults: prunedCalls(visibleEvents(events)).size,
      settings: this.settings,
    };
  }

  cacheReport(): CacheReport {
    return explainLastMiss(this.events(), this.opts.cacheRetention, this.opts.cwd);
  }

  stepStats(): StepStat[] {
    return stepStats(this.events());
  }

  // ── instructions ───────────────────────────────────────────────

  /**
   * Instruction files as the model will see them: invisible characters removed. Anything
   * else suspicious (hidden comments, "ignore previous instructions", curl | sh) is kept,
   * since the user wrote most of these files, but reported once per change.
   */
  private currentInstructions(): InstructionFile[] {
    if (this.opts.instructions === false) return [];
    if (this.opts.instructions) return this.opts.instructions;
    const memory = this.opts.memory && !this.opts.subagent ? this.opts.memory.snapshot() : [];
    return [...loadInstructions(this.opts.cwd, this.opts.configDir ?? ""), ...memory].map((f) => {
      const { cleaned, findings } = scanInstructions(f.text);
      const key = `${f.path}:${shortHash(f.text)}`;
      if (findings.length > 0 && !this.reportedScans.has(key)) {
        this.reportedScans.add(key);
        const shown = findings.slice(0, 5).map((x) => `line ${x.line}: ${x.detail}`).join("; ");
        this.record({
          type: "notice",
          level: "warning",
          text: `${displayPathIn(this.opts.cwd, f.path)} has content worth checking: ${shown}${findings.length > 5 ? `; and ${findings.length - 5} more` : ""}. Invisible characters were removed; read the file if you did not write it.`,
        });
      }
      return { ...f, text: cleaned };
    });
  }

  /** The instruction files the model last saw, from the log. */
  private latestInstructions(events: readonly LoggedEvent[]) {
    let files: InstructionFile[] = [];
    for (const e of visibleEvents(events)) {
      if (e.type === "context.instructions") files = e.files;
      else if (e.type === "context.compacted" || e.type === "context.handoff") files = e.restored.instructions;
    }
    return files;
  }

  /** When AGENTS.md changed on disk, append the new text; the original stays, so the cached prefix holds. */
  private recordInstructionChanges(events: readonly LoggedEvent[]): void {
    if (this.opts.instructions !== undefined) return;
    const seen = this.latestInstructions(events);
    // Memory stays as it was at the start (Phase 5 §2.3); only instruction files are refreshed.
    const current = [...this.currentInstructions().filter((f) => f.kind !== "memory"), ...seen.filter((f) => f.kind === "memory")];
    if (JSON.stringify(current) === JSON.stringify(seen)) return;
    this.record({ type: "context.instructions", files: current, update: true });
  }

  private snapshotNow(): Record<string, string> {
    return { ...(this.opts.snapshot ?? environmentSnapshot)(this.opts.cwd), "permission mode": this.permissionMode };
  }

  private async writeTitle(firstMessage: string): Promise<void> {
    const small = this.opts.smallModel;
    if (!small) return;
    try {
      const stream = this.opts.provider.stream({
        model: small,
        system: "You name chat sessions. Reply with a title of three to six words that says what the user wants. No quotes, no full stop.",
        messages: [{ role: "user", text: firstMessage.slice(0, 2000) }],
        sessionId: `${this.id}-title`,
      });
      for await (const event of stream) {
        if (event.type !== "done" || event.result.stopReason !== "stop") continue;
        const title = event.result.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim().replace(/^["']|["'.]$/g, "");
        if (title && title.length <= 80) this.opts.log.setTitle(this.id, title);
      }
    } catch {
      // The first message stays as the title.
    }
  }

  // ── taste ──────────────────────────────────────────────────────

  /** How this turn left the files it changed: what differs next time is the user's. */
  private noteWork(): void {
    const { taste } = this.opts;
    if (!taste || this.opts.subagent) return;
    const begun = this.events().findLastIndex((e) => e.type === "user.message" && !e.steer);
    const proof = this.events().slice(begun + 1).findLast((e) => e.type === "turn.proof");
    const files = proof?.type === "turn.proof" ? proof.proof.files.map((f) => f.path) : [];
    if (files.length > 0) this.checkpointChain = this.checkpointChain.then(() => (this.lastCheckpointId ? taste.left(this.lastCheckpointId, files) : undefined));
  }

  private noteRefusal(name: string, args: Record<string, unknown>, words: string | undefined): void {
    if (!this.opts.taste || this.opts.subagent || (name !== "edit" && name !== "write")) return;
    const edit = refusedEdit(args);
    if (edit) this.opts.taste.add({ kind: "refused", path: edit.path, what: this.redactor.redact(edit.what), ...(words?.trim() ? { words: words.trim().slice(0, 500) } : {}), at: Date.now() });
  }

  /** `/taste`: one rule from the user's corrections, added to AGENTS.md on their yes. */
  async tasteCommand(arg: string): Promise<string> {
    const { taste } = this.opts;
    if (!taste) return 'Corrections are not noted here ("taste": false in the config).';
    const [what = ""] = arg.trim().split(/\s+/);
    const own = arg.trim().slice(what.length).trim();
    const { proposal, notes } = taste;
    switch (what.toLowerCase()) {
      case "":
        break;
      case "notes":
        return notes.length === 0 ? NO_NOTES : notes.map((n, i) => `${i + 1}. ${n.kind === "changed" ? "You changed" : "You refused"} ${n.path}${n.words ? `: "${n.words}"` : ""}\n${n.what}`).join("\n\n");
      case "forget":
        taste.clear();
        return "The notes are cleared.";
      case "no":
        if (!proposal) return "There is no rule to refuse. /taste proposes one.";
        taste.settle(true);
        return "Dropped. It will not be proposed again.";
      case "yes": {
        if (!proposal) return "There is no rule to add. /taste proposes one.";
        const rule = own ? cleanRule(own) : proposal.rule;
        if (!rule) return "A rule is one sentence, up to 300 characters.";
        const top = existsSync(rulesFile(this.opts.cwd)) ? this.opts.cwd : (repoRoot(this.opts.cwd) ?? this.opts.cwd);
        const file = addRule(top, rule);
        taste.settle(false);
        return `Added to ${displayPath(this.opts.cwd, file)}: ${rule}`;
      }
      default:
        return TASTE_USAGE;
    }
    if (proposal) return ruleText(proposal);
    if (notes.length === 0) return NO_NOTES;
    const instructions = loadInstructions(this.opts.cwd, this.opts.configDir ?? "").map((f) => f.text).join("\n\n");
    const found = parseRule(await this.askBare(TASTE_SYSTEM, tastePrompt(notes, instructions, taste.refused), "/taste"), notes);
    if (!found) return `No habit shows yet in ${notes.length === 1 ? "one correction" : `${notes.length} corrections`}. /taste notes shows them.`;
    taste.propose(found);
    return ruleText(found);
  }

  /** One question to the model with nothing of the conversation, and no tools. */
  private async askBare(system: string, text: string, about: string, signal: AbortSignal = AbortSignal.timeout(120_000)): Promise<string> {
    const model = this.modelInfo;
    const started = performance.now();
    let answer = "";
    let usage: Usage = ZERO_USAGE;
    if (model.provider === "agent") {
      if (!this.opts.agentBackends) throw new Error("Agents are not available in this session.");
      this.agentBridge ??= new AgentBridge(this.agentBridgeHost(), this.opts.agentBackends);
      ({ answer, usage } = await this.agentBridge.aside(`${system}\n\n${text}`, signal, true));
    } else {
      for await (const event of this.opts.provider.stream({ model, system, messages: [{ role: "user", text }], tools: [], sessionId: `${this.id}-aside`, signal })) {
        if (event.type !== "done") continue;
        usage = event.result.usage;
        if (event.result.error) throw new Error(event.result.error);
        answer = event.result.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
      }
    }
    this.record({ type: "aside.answered", question: about, answer: this.redactor.redact(answer), model: modelRef(model), usage, durationMs: Math.round(performance.now() - started) });
    return answer;
  }

  // ── checkpoints and rewind ─────────────────────────────────────

  private async checkpoint(label: string): Promise<string | undefined> {
    const store = this.opts.checkpoints;
    if (!store || this.opts.subagent) return undefined;
    try {
      const cp = await store.snapshot(label);
      if (!cp) return undefined;
      if (cp.id !== this.lastCheckpointId) {
        this.record({ type: "checkpoint.created", id: cp.id, label });
        this.lastCheckpointId = cp.id;
      }
      return cp.id;
    } catch {
      return undefined;
    }
  }

  /** User messages that can be rewound to, oldest first. */
  rewindPoints(): { seq: number; text: string; ts: number }[] {
    return visibleEvents(this.events()).flatMap((e) => (e.type === "user.message" ? [{ seq: e.seq, text: e.text, ts: e.ts }] : []));
  }

  /** Undo the last turn: files back to how they were before it, and the turn hidden from the model. */
  async undo(): Promise<string> {
    const last = this.rewindPoints().at(-1);
    if (!last) return "Nothing to undo.";
    return this.rewind(last.seq, { files: true, conversation: true });
  }

  /**
   * Go back to just before a user message. Files are restored from the checkpoint taken
   * when that turn started; the conversation from that message on is hidden. Both can be
   * undone with redo.
   */
  async rewind(userSeq: number, what: { files: boolean; conversation: boolean }): Promise<string> {
    if (this.busy) return "Wait for the current turn to finish, or press esc first.";
    await this.checkpointChain;
    const events = this.events();
    const target = events.find((e) => e.seq === userSeq && e.type === "user.message");
    if (!target) return "That message is not in this session.";
    let checkpoint: string | undefined;
    for (const e of events) if (e.type === "checkpoint.created" && e.seq < userSeq) checkpoint = e.id;
    const lines: string[] = [];
    let before: string | undefined;
    let filesDone = false;
    if (what.files) {
      const store = this.opts.checkpoints;
      if (!store || !checkpoint) {
        lines.push("Files were not changed: there is no checkpoint from before that message.");
      } else {
        this.opts.taste?.forget();
        const result = await store.restore(checkpoint);
        before = result.before.id;
        this.lastCheckpointId = undefined;
        filesDone = true;
        lines.push(result.changed.length === 0 ? "No files needed changing." : `Restored ${result.changed.length} file(s): ${result.changed.slice(0, 8).map((c) => `${c.path} (${c.status === "added" ? "removed" : c.status === "deleted" ? "brought back" : "reverted"})`).join(", ")}${result.changed.length > 8 ? ", …" : ""}.`);
      }
    }
    const ranCommands = events.some((e) => e.seq > userSeq && e.type === "assistant.message" && e.parts.some((p) => p.type === "toolCall" && p.name === "bash"));
    this.record({
      type: "conversation.rewound",
      toSeq: userSeq - 1,
      ...(checkpoint ? { checkpoint } : {}),
      ...(before ? { before } : {}),
      files: filesDone,
      conversation: what.conversation,
    });
    if (what.conversation) {
      lines.unshift("The conversation from that message on is hidden from the model.");
      this.state.todos = todosFrom(visibleEvents(this.events()));
    }
    if (filesDone && ranCommands) lines.push("Commands ran in that range: changes outside the workspace, or to things that are not files, were not undone.");
    lines.push("Use /redo to bring it back.");
    const message = lines.join(" ");
    this.record({ type: "notice", level: "info", text: message });
    return message;
  }

  /** Undo the last rewind, if nothing has been said since. */
  async redo(): Promise<string> {
    if (this.busy) return "Wait for the current turn to finish, or press esc first.";
    const events = this.events();
    const restored = new Set(events.flatMap((e) => (e.type === "conversation.restored" ? [e.rewindSeq] : [])));
    const rewind = [...events].reverse().find((e) => e.type === "conversation.rewound" && !restored.has(e.seq));
    if (rewind?.type !== "conversation.rewound") return "Nothing to redo.";
    if (events.some((e) => e.seq > rewind.seq && e.type === "user.message")) return "Cannot redo: the conversation has moved on since the rewind.";
    let filesNote = "";
    if (rewind.files && rewind.before && this.opts.checkpoints) {
      const result = await this.opts.checkpoints.restore(rewind.before);
      this.lastCheckpointId = undefined;
      filesNote = ` Restored ${result.changed.length} file(s).`;
    }
    this.record({ type: "conversation.restored", rewindSeq: rewind.seq, ...(rewind.before ? { checkpoint: rewind.before } : {}) });
    this.state.todos = todosFrom(visibleEvents(this.events()));
    const message = `Brought back what was undone.${filesNote}`;
    this.record({ type: "notice", level: "info", text: message });
    return message;
  }

  // ── budgets ────────────────────────────────────────────────────

  setBudget(limits: BudgetLimits | undefined): void {
    if (limits) this.opts.budget = limits;
    else delete this.opts.budget;
    this.budgetWarned = false;
  }

  get budget(): BudgetLimits | undefined {
    return this.opts.budget;
  }

  private budgetExceeded(): boolean {
    const stats = this.stats();
    const steps = this.events().filter((e) => e.type === "assistant.message").length;
    const t = stats.total;
    const state = checkBudget(this.opts.budget, { usd: t.cost + this.crew.spending(), tokens: t.input + t.output + t.cacheRead + t.cacheWrite, steps });
    if (!state) return false;
    if (state.exceeded) {
      this.record({ type: "notice", level: "warning", text: `Stopped: the session budget is used up (${state.detail}). Raise it with /budget to continue.` });
      return true;
    }
    if (state.warn && !this.budgetWarned) {
      this.budgetWarned = true;
      this.emit({ type: "budget.warning", sessionId: this.id, share: state.share, detail: state.detail });
    }
    return false;
  }

  // ── session search ─────────────────────────────────────────────

  /** This session and every session it continues, newest first. */
  lineage(): string[] {
    const ids: string[] = [];
    let id: string | undefined = this.id;
    while (id && !ids.includes(id)) {
      ids.push(id);
      id = this.opts.log.getSession(id)?.parentId ?? undefined;
    }
    return ids;
  }

  /** User and assistant messages of another session, for session_search (Phase 5 §3.2). */
  private transcriptOf(idOrSuffix: string): { title: string | null; cwd: string; createdAt: number; text: string } | undefined {
    const row = this.opts.log.findSession(idOrSuffix);
    if (!row) return undefined;
    const lines: string[] = [];
    for (const e of this.opts.log.events(row.id)) {
      if (e.type === "user.message") lines.push(`User: ${e.text.split('\n\n<file path="')[0]!.trim()}`);
      else if (e.type === "assistant.message") {
        const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
        if (text) lines.push(`Assistant: ${text}`);
      } else if (e.type === "context.compacted" || e.type === "context.handoff") lines.push(`(summary of what came before: ${e.summary.slice(0, 1_500)})`);
    }
    let text = lines.join("\n\n");
    if (text.length > 8_000) text = `${text.slice(0, 2_000)}\n\n[…]\n\n${text.slice(-6_000)}`;
    return { title: row.title, cwd: row.cwd, createdAt: row.createdAt, text };
  }

  private searchSessions(q: SessionSearchQuery): SessionSearchResult {
    const sessions = this.lineage();
    const limit = q.limit ?? 10;
    const hits: SessionSearchHit[] = [];
    let truncated = false;
    const needle = q.query?.toLowerCase();
    const snippet = (text: string): string => {
      if (!needle || text.length <= 800) return text;
      const at = Math.max(text.toLowerCase().indexOf(needle), 0);
      const start = Math.max(at - 300, 0);
      return `${start > 0 ? "…" : ""}${text.slice(start, at + needle.length + 300)}${at + needle.length + 300 < text.length ? "…" : ""}`;
    };
    for (const sessionId of sessions) {
      const events = this.opts.log.events(sessionId);
      for (let i = events.length - 1; i >= 0; i--) {
        const e = events[i]!;
        if (q.callId) {
          if (e.type === "tool.result" && e.callId === q.callId) return { hits: [{ sessionId, seq: e.seq, kind: "tool result", tool: e.name, callId: e.callId, text: e.content }], sessions, truncated: false };
          continue;
        }
        if (!needle) continue;
        const candidates: { kind: string; text: string; tool?: string; callId?: string }[] = [];
        if (e.type === "user.message") candidates.push({ kind: "user message", text: e.text });
        else if (e.type === "assistant.message") {
          const text = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
          if (text) candidates.push({ kind: "assistant reply", text });
          for (const p of e.parts) if (p.type === "toolCall") candidates.push({ kind: "tool call", tool: p.name, callId: p.id, text: JSON.stringify(p.args) });
        } else if (e.type === "tool.result") candidates.push({ kind: "tool result", tool: e.name, callId: e.callId, text: e.content });
        else if (e.type === "context.compacted" || e.type === "context.handoff") candidates.push({ kind: "summary", text: e.summary });
        else if (e.type === "user.shell") candidates.push({ kind: "user shell command", text: `$ ${e.command}\n${e.output}` });
        for (const c of candidates) {
          if (!c.text.toLowerCase().includes(needle)) continue;
          if (hits.length >= limit) {
            truncated = true;
            break;
          }
          hits.push({ sessionId, seq: e.seq, kind: c.kind, ...(c.tool ? { tool: c.tool } : {}), ...(c.callId ? { callId: c.callId } : {}), text: snippet(c.text) });
        }
        if (truncated) return { hits, sessions, truncated };
      }
    }
    return { hits, sessions, truncated };
  }

  // ── subagents ──────────────────────────────────────────────────

  /** Whether a helper may change files: not one that only reads, and none in plan mode. */
  private helperEdits(agent: string, own?: AgentDefinition): boolean {
    if (this.permissionMode === "plan" || agent === "explore") return false;
    return (own ?? this.opts.agents?.find((a) => a.name === agent))?.mode !== "plan";
  }

  /** Where copies of the project are kept, when helpers that edit can have one. */
  private copyStore(): string | undefined {
    const { dataDir, isolation, background } = this.helperSettings;
    if (!background || isolation === "none" || !dataDir || this.state.exec) return undefined;
    // A project without a commit has nothing a copy could start from. Once it has, it stays so.
    this.copyable ||= spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: this.opts.cwd, stdio: "ignore", windowsHide: true }).status === 0;
    return this.copyable ? dataDir : undefined;
  }

  private helperModel(req: HelperRequest): ModelInfo {
    const custom = req.own ?? this.opts.agents?.find((a) => a.name === req.agent);
    const wanted = this.helperSettings.models?.[req.agent] ?? custom?.model;
    return (wanted && this.opts.provider.resolveModel(wanted)) || this.modelInfo;
  }

  private crewHost(): CrewHost {
    const session = this;
    return {
      cwd: this.opts.cwd,
      sessionId: () => this.id,
      settings: () => this.helperSettings,
      copies: () => this.copyStore(),
      edits: (req) => this.helperEdits(req.agent, req.own),
      onAgent: (req) => this.helperModel(req).provider === "agent",
      open: (req, at) => this.openHelper(req, at),
      checks: () => {
        const facts = this.projectFacts();
        return this.helperSettings.checks ?? [facts.types, facts.test].filter((c): c is string => Boolean(c));
      },
      mayBringIn: (ask, signal) => this.mayBringIn(ask, signal),
      writing: (paths) => this.keeper.noteBefore(paths),
      written: async (paths, evidence) => {
        this.keeper.noteChange(paths);
        // The checks ran on exactly what the folder holds now.
        for (const [i, e] of evidence.entries()) {
          if (e.passed === undefined) continue;
          const id = `helper-check-${randomUUID().slice(0, 8)}-${i}`;
          await this.keeper.commandStarts(id, e.command);
          await this.keeper.command(id, e.command, e.tail ?? "", e.passed ? 0 : 1);
        }
      },
      shared: (_req, event) => this.countAsOwn(event),
      approval: (child, id, req, event) => {
        if (event.type === "permission.requested") {
          const request = { ...event.request, title: `[${id} ${req.agent}] ${event.request.title}` };
          this.childApprovals.set(event.request.callId, { child, request });
          this.emit({ type: "permission.requested", sessionId: this.id, request });
        } else if (event.type === "permission.resolved" && this.childApprovals.delete(event.callId)) {
          this.emit({ type: "permission.resolved", sessionId: this.id, callId: event.callId });
        }
      },
      record: (event) => {
        this.record(event);
        if (event.type === "helper.note" || (event.type === "helper.ended" && !event.waited)) session.untold = true;
      },
      changed: (helper) => this.emit({ type: "helper.changed", sessionId: this.id, helper }),
      wake: () => this.wake(),
    };
  }

  /** What a helper in the same folder changes and runs counts as this session's work. */
  private countAsOwn(event: SessionEvent): void {
    if (event.type === "tool.started") {
      const a = event.call.args;
      if (event.call.name === "edit" || event.call.name === "write") this.keeper.noteBefore(editedPaths(a).map((p) => resolvePathIn(this.opts.cwd, p)));
      if (event.call.name === "bash" && typeof a.command === "string") void this.keeper.commandStarts(event.call.id, a.command);
    } else if (event.type === "tool.result") {
      const d = event.details;
      if ((event.name === "edit" || event.name === "write") && !event.isError) this.keeper.noteChange(changedPaths(d).map((p) => resolvePathIn(this.opts.cwd, p)));
      if (event.name === "bash" && typeof d?.command === "string" && !d.background) void this.keeper.command(event.callId, d.command, event.content, typeof d.exitCode === "number" ? d.exitCode : null);
    }
  }

  /** A helper's own session, new or gone on with. */
  private openHelper(req: HelperRequest, at: { cwd: string; ownCopy: boolean; childId?: string; port?: number }): Session {
    const { mode: _mode, subagent: _sub, budget: _budget, checkpoints: _cp, systemPromptAppend: _append, helpers: _helpers, ...base } = this.opts;
    const custom = req.own ?? this.opts.agents?.find((a) => a.name === req.agent);
    // Same system prompt and tools as the parent, so a fork's first request reuses the parent's cache.
    // Explore agents are held to reading by plan mode, not by a smaller tool list. Custom agents
    // get their own prompt, tools and model, and never a mode wider than the parent's.
    const tools = custom ? this.tools.filter((t) => !/^task(_|$)/.test(t.name) && (!custom.tools || custom.tools.includes(t.name))) : this.tools;
    // Edits in a copy touch nothing of the user's: they are asked about once, when the work comes back.
    const inCopy = at.ownCopy && this.permissionMode === "ask" ? "auto-edit" : this.permissionMode;
    const mode = req.agent === "explore" ? "plan" : custom?.mode ? narrowerMode(custom.mode, this.permissionMode) : inCopy;
    const spent = at.childId ? sessionStats(this.opts.log.events(at.childId)).total.cost : 0;
    const left = this.opts.budget?.usd !== undefined ? Math.max(this.opts.budget.usd - this.stats().total.cost - this.crew.spending(), 0) : undefined;
    const forkUpto = req.fork && !at.childId ? (this.events().at(-1)?.seq ?? 0) : undefined;
    const opts: SessionOptions = {
      ...base,
      cwd: at.cwd,
      model: this.helperModel(req),
      tools,
      mode,
      rules: { ...this.opts.rules, allow: [...(this.opts.rules?.allow ?? []), ...this.sessionRules] },
      ...(req.fork ? { instructions: false as const } : {}),
      ...(custom ? { systemPromptAppend: custom.prompt } : {}),
      subagent: { parentId: this.id, agent: req.agent, ...(mode !== "plan" ? { proof: true } : {}), ...(forkUpto !== undefined ? { forkUpto } : {}) },
      ...(left !== undefined ? { budget: { usd: spent + left * Math.min(Math.max(this.helperSettings.share ?? 0.25, 0.01), 1) } } : {}),
      jobPollMs: 0,
      guardianParent: (task) => this.guardianContextFor(task),
    };
    const child = at.childId ? Session.resume(at.childId, opts) : Session.create(opts);
    if (at.port) child.state.env = { PORT: String(at.port) };
    return child;
  }

  /** Whether a helper's work may come into the folder: judged as the edits it is, and asked about when nothing proves it. */
  private async mayBringIn(ask: Parameters<CrewHost["mayBringIn"]>[0], signal: AbortSignal): Promise<{ allow: boolean; why?: string }> {
    const root = this.opts.cwd;
    const files = ask.end.changes ?? [];
    const inputs = files.map((f): PermissionInput => ({ tool: "edit", kind: "write", subject: f.path, paths: [resolve(root, f.path)], root }));
    const verdicts = inputs.map((i) => checkPermission(i, this.permissionMode, this.effectiveRules()));
    const denied = verdicts.findIndex((v) => v.decision === "deny");
    if (denied >= 0) return { allow: false, why: `Its work stays out of the project: ${files[denied]!.path} may not be changed (${verdicts[denied]!.reason ?? "a rule says no"}).` };
    const free = this.permissionMode === "full" || this.permissionMode === UNRESTRICTED;
    if (verdicts.every((v) => v.decision === "allow") && (free || !ask.unproven)) return { allow: true };
    const lines = files.reduce((n, f) => [n[0]! + f.added, n[1]! + f.removed], [0, 0]);
    const gate = ask.unproven ?? "the work of a helper comes into your folder";
    const request: PermissionRequest = {
      callId: `helper-${ask.id}-${randomUUID().slice(0, 8)}`,
      tool: "task",
      title: `Bring in the work of ${ask.id} (${ask.request.description}): ${files.length} file${files.length === 1 ? "" : "s"}, +${lines[0]} −${lines[1]}`,
      detail: ask.patch,
      suggestedRule: "edit",
      gate,
      ...(this.opts.checkpoints ? { undo: "/undo can take this back." } : {}),
    };
    const decision = await this.awaitUserForAgent(request, { ...inputs[0]!, paths: inputs.flatMap((i) => i.paths), gate }, signal);
    if (decision.allow) return { allow: true };
    return { allow: false, why: decision.interrupted ? "It was stopped before its work came in." : `The user did not let its work into the project${decision.feedback ? `, and said: "${decision.feedback}"` : "."}` };
  }

  /** The task tool's way to the helpers. */
  private helperService(): HelperService {
    const explain = (id: string, waitingFor?: string) => ({ id, ...(waitingFor ? { waitingFor } : {}) });
    return {
      edits: (agent) => this.helperEdits(agent),
      ownCopy: (agent) => this.helperEdits(agent) && this.copyStore() !== undefined,
      run: async (req, ctx) => {
        const known = ["explore", "general", ...(this.opts.agents ?? []).map((a) => a.name)];
        if (!known.includes(req.agent)) throw new ToolError(`There is no agent called "${req.agent}". Available: ${known.join(", ")}.`, undefined, "fix-arguments");
        const { id, ended, freed } = this.crew.start(req, (text) => ctx.progress(text));
        if (!req.wait) return explain(id, this.crew.views().find((v) => v.id === id)?.waitingFor);
        const stop = () => void this.crew.stop(id);
        ctx.signal.addEventListener("abort", stop, { once: true });
        if (ctx.signal.aborted) stop();
        // A message that must reach the model now ends the wait, not the helper.
        if (this.helperSettings.background) ctx.state.detachable.set(ctx.callId, () => this.crew.release(id));
        try {
          return await Promise.race([ended.then((round) => ({ id, round })), freed.then((why) => explain(id, why))]);
        } finally {
          ctx.signal.removeEventListener("abort", stop);
          ctx.state.detachable.delete(ctx.callId);
        }
      },
      send: (id, text) => this.crew.send(id, text),
      stop: async (id) => {
        const end = await this.crew.stop(id);
        return end ? `${id} is stopped.${end.changes?.length ? ` It had changed ${end.changes.length} file(s) in its copy; you are told more in a moment.` : ""}` : `${id} had ended already.`;
      },
    };
  }

  // ── helpers, for the user ──────────────────────────────────────

  get helpers(): readonly HelperView[] {
    return this.crew.views();
  }

  /** Helpers that go on by themselves while the model does something else. */
  get helpersAtWork(): readonly HelperView[] {
    return this.crew.background;
  }

  /** The session of a helper that works now, to follow it. */
  helperSession(id: string): Session | undefined {
    return this.crew.session(id);
  }

  sendToHelper(id: string, text: string): string {
    return this.crew.send(id, text);
  }

  async stopHelper(id: string): Promise<boolean> {
    return (await this.crew.stop(id)) !== undefined;
  }

  stopHelpers(): string[] {
    return this.crew.stopAll();
  }

  resumeHelper(id: string): string {
    return this.crew.resume(id);
  }

  dropHelper(id: string): Promise<string> {
    return this.crew.drop(id);
  }

  /** Bring in a helper's work although its checks did not pass. */
  takeHelper(id: string): Promise<string> {
    return this.crew.take(id);
  }

  get helpersInBackground(): boolean {
    return this.helperSettings.background === true;
  }

  /** Let the model go on while helpers work, or not. Changes its tools, so the next request is read anew. */
  setHelpersInBackground(on: boolean): void {
    if (on === this.helpersInBackground) return;
    this.helperSettings.background = on;
    this.baseTools = withHelperTools(this.baseTools, this.opts.agents ?? [], on);
    this.rebuildTools();
  }

  /** Resolves when nothing goes on any more: no turn, no helper, nothing to tell. For runs that end with their work. */
  async settled(): Promise<void> {
    for (;;) {
      if (this.running) await this.running;
      else if (this.crew.background.length > 0) await this.crew.next();
      else if (this.crew.waitsToTell.length > 0) await new Promise((r) => setTimeout(r, 10));
      else return;
    }
  }

  /** One of the project's checks, judged like the model's commands. Undefined when it would have to ask, or cannot run. */
  async check(command: string, signal: AbortSignal, seconds: number): Promise<{ output: string; exitCode: number | null } | undefined> {
    const local = localCommand(command, this.opts.cwd);
    return local ? this.runQuietly(local, signal, seconds) : undefined;
  }

  // ── news ───────────────────────────────────────────────────────

  /** Something happened that the model should know. Idle, it starts a turn; at work, it is told between two steps. */
  private wake(): void {
    if (this.isClosed || this.running) return;
    if (this.events().some((e) => e.type === "user.message" || e.type === "context.handoff")) void this.prompt(this.newsLine());
  }

  private get hasNews(): boolean {
    return this.untold || this.crew.waitsToTell.length > 0;
  }

  private newsLine(): string {
    const ids = this.crew.waitsToTell;
    if (ids.length === 0) return "[Something you started has news. It is above.]";
    return `[Helper${ids.length === 1 ? "" : "s"} ${ids.join(" and ")} finished. What came back is above.]`;
  }

  /** Between two steps: bring in what helpers finished, and tell the model what happened meanwhile. */
  private async giveNews(): Promise<string> {
    if (!this.hasNews) return "";
    await this.crew.deliver();
    this.untold = false;
    const news = unsaidNews(this.events());
    if (news) this.record({ type: "news.given" });
    return news;
  }

  // ── background jobs ────────────────────────────────────────────

  private checkJobs(): void {
    for (const job of this.state.jobs.values()) {
      if (job.exitCode === undefined || this.reportedJobs.has(job.id)) continue;
      this.reportedJobs.add(job.id);
      let tail = "";
      try {
        const text = readFileSync(job.logPath, "utf8");
        tail = text.length > 2000 ? `…${text.slice(-2000)}` : text;
      } catch {
        tail = "(no output)";
      }
      this.record({ type: "job.finished", jobId: job.id, command: job.command, exitCode: job.exitCode, tail: this.redactor.redact(tail) });
      void this.keeper.command(job.id, job.command, tail, job.exitCode);
      // It ended while the model looked at it: nothing new to say.
      if (job.told) continue;
      // Idle: start a turn so "run it and tell me" works without waiting. Busy: the note goes with the next step.
      if (!this.busy && this.events().some((e) => e.type === "user.message")) {
        void this.prompt(`[Background job ${job.id} finished. Its output is above.]`);
      } else this.untold = true;
    }
  }

  // ── plumbing ───────────────────────────────────────────────────

  /** Persist first, then publish: a viewer never sees an event the log does not have. */
  private record(data: LoggedEventData): LoggedEvent {
    const event = this.opts.log.append(this.id, data);
    this.emit(event);
    return event;
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken viewer must not break the session.
      }
    }
  }

  // ── agent backends ─────────────────────────────────────────────

  /** A turn run by an ACP agent instead of the model provider (Phase 4 §5.3). */
  private async runAgentTurn(text: string, controller: AbortController): Promise<void> {
    let reason: TurnEndReason = "done";
    try {
      if (this.budgetExceeded()) reason = "budget";
      else if (!this.opts.agentBackends) {
        this.record({ type: "notice", level: "error", text: `${this.modelInfo.name} is an agent backend, and agent backends are not available here.` });
        reason = "error";
      } else {
        this.agentBridge ??= new AgentBridge(this.agentBridgeHost(), this.opts.agentBackends);
        this.agentScheduler = new Scheduler();
        reason = await this.agentBridge.runTurn(text, controller.signal);
        // Sending an agent back is one more prompt in its conversation.
        for (let back; reason === "done" && !controller.signal.aborted && (back = await this.sendBack(controller.signal)); ) {
          reason = await this.agentBridge.runTurn(`<fry-check>\n${back}\n</fry-check>`, controller.signal, true);
        }
      }
    } catch (error) {
      this.record({ type: "notice", level: "error", text: `The agent backend failed: ${error instanceof Error ? error.message : String(error)}` });
      reason = "error";
    } finally {
      if (controller.signal.aborted) reason = "interrupted";
      // Agents may change files without asking Fry: snapshot so /undo and /rewind see the turn.
      this.checkpointChain = this.checkpointChain.then(() => this.checkpoint("after step"));
      await this.closeRecord(controller.signal);
      this.noteWork();
      this.record({ type: "turn.ended", reason });
    }
  }

  private agentBridgeHost(): ConstructorParameters<typeof AgentBridge>[0] {
    return {
      sessionId: () => this.id,
      cwd: this.opts.cwd,
      model: () => this.modelInfo,
      events: () => this.events(),
      record: (data) => {
        if (data.type === "agent.tool" && !this.harnessed()) this.watchAgentTool(data);
        this.record(data);
      },
      emit: (event) => {
        if (event.type === "agent.tool.progress" && !this.harnessed()) this.watchAgentTool(event.tool);
        this.emit(event);
      },
      mode: () => this.permissionMode,
      rules: () => this.effectiveRules(),
      ask: (request, input, signal) => this.awaitAgentApproval(request, input, signal),
      markRead: (path) => this.state.files.mark(path),
      setTodos: (todos) => {
        this.state.todos = todos;
      },
      ...(this.opts.secretFiles ? { secretFiles: this.opts.secretFiles } : {}),
      redact: (text) => this.redactor.redact(text),
      tools: (spec) => this.agentTools(spec),
      steered: (id) => {
        const message = this.inbox.find((m) => m.id === id);
        if (!message) return;
        this.leave(message, "delivered");
        this.record({ type: "user.message", text: message.text, steer: true });
      },
      callUsage: (callId) => {
        const usage = this.agentCallUsage.get(callId);
        this.agentCallUsage.delete(callId);
        return usage;
      },
      callRecord: (callId) => {
        const record = this.agentCallRecords.get(callId);
        this.agentCallRecords.delete(callId);
        return record;
      },
    };
  }

  /** An agent runs one of its own tools: what it reports is the evidence. */
  private watchAgentTool(tool: AgentToolState): void {
    if (this.agentToolsSeen.has(tool.callId)) return;
    const paths = (tool.locations ?? []).map((l) => resolvePathIn(this.opts.cwd, l.path));
    const changes = tool.kind === "edit" || tool.kind === "delete" || tool.kind === "move";
    const command = tool.kind === "execute" ? (tool.command ?? tool.title.replace(/^[$`\s]+|`+$/g, "")) : undefined;
    if (command) void this.keeper.commandStarts(tool.callId, command);
    if (tool.status !== "completed" && tool.status !== "failed") {
      if (changes) this.keeper.noteBefore(paths);
      return;
    }
    this.agentToolsSeen.add(tool.callId);
    if (command) {
      const output = (tool.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
      // Started in the background, it has not ended. And only claude's "completed" means exit code 0.
      const running = /\brunning in (?:the )?background\b/i.test(output.slice(0, 300));
      const code = running ? null : tool.status === "failed" ? 1 : this.modelInfo.provider === "agent" && /^claude(\/|$)/.test(this.modelInfo.id) ? 0 : null;
      void this.keeper.command(tool.callId, command, output, code);
    } else if (changes && tool.status === "completed") this.keeper.noteChange(paths);
  }

  /** Whether the model is an agent used for its model only, with Fry's prompt and tools. */
  private harnessed(): boolean {
    return this.modelInfo.provider === "agent" && this.opts.agentBackends?.get(agentParts(this.modelInfo).agentId)?.harness === "fry";
  }

  /** What subagents started by an agent's calls used, until the call is logged. */
  private readonly agentCallUsage = new Map<string, Usage>();
  private readonly agentCallRecords = new Map<string, { name: string; details: Record<string, unknown> }>();

  /** The tools an agent backend is given: all of Fry's when Fry is its harness, else the attached ones and those it has nothing like. */
  private servedTools(): AnyTool[] {
    if (this.harnessed()) return this.tools;
    return [...this.baseTools.filter((t) => t.offer === "agents"), ...this.attachedTools()];
  }

  private attachedTools(): AnyTool[] {
    return [...this.attached.values()].flatMap((g) => g.tools);
  }

  /** The tools offered to an agent backend over MCP; undefined when there are none or it cannot take them. */
  private async agentTools(spec: AgentSpec): Promise<AgentToolsOffer | undefined> {
    const groups = [...this.attached.values()];
    const names = this.servedTools().map((t) => t.name);
    if (names.length === 0) return undefined;
    if (!agentTakesTools(spec)) {
      const missed = this.attachedTools().map((t) => t.name);
      if (!this.warnedAgentTools && missed.length > 0) {
        this.warnedAgentTools = true;
        this.record({ type: "notice", level: "warning", text: `${spec.name} cannot use Fry's own tools (${missed.join(", ")}), so it does not see them. Use Claude Code or one of Fry's models.` });
      }
      return undefined;
    }
    this.toolServer ??= startToolServer({
      list: () => this.servedTools().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, ...(t.kind === "read" ? { readOnly: true } : {}) })),
      call: (name, args, callId) => this.callForAgent(name, args, callId),
    });
    let server: ToolServer;
    try {
      server = await this.toolServer;
    } catch (error) {
      this.toolServer = undefined;
      this.record({ type: "notice", level: "error", text: `Could not hand Fry's tools to ${spec.name}: ${error instanceof Error ? error.message : String(error)}` });
      return undefined;
    }
    const prompt = groups.flatMap((g) => (g.prompt ? [g.prompt.trim()] : [])).join("\n\n");
    const attached = prompt ? { attached: prompt } : {};
    if (spec.harness === "fry") return { url: server.url, token: server.token, names, prompt: this.systemText, replace: true, ...(this.opts.agentSearch && !names.includes(SEARCH_TOOL) ? { search: true } : {}), ...attached };
    return { url: server.url, token: server.token, names, ...(prompt ? { prompt } : {}), ...attached };
  }

  /** An agent called one of Fry's tools: judged and run exactly as Fry's own model's call would be. */
  private async callForAgent(name: string, args: Record<string, unknown>, callId?: string): Promise<ServedResult> {
    const signal = this.controller?.signal;
    if (!signal || signal.aborted) return { content: "No turn is running in Fry, so this did not run.", isError: true };
    if (!this.servedTools().some((t) => t.name === name)) return { content: `There is no tool called ${name} any more.`, isError: true };
    this.agentScheduler ??= new Scheduler();
    const call: ToolCallPart = { type: "toolCall", id: callId ?? `fry_${randomUUID()}`, name, args };
    const outcome = await this.startCall(call, this.agentScheduler, signal, true);
    const used = outcome.details?.usage;
    if (name === "task" && isUsage(used)) this.agentCallUsage.set(call.id, used);
    if (ON_RECEIPT.has(name) && outcome.details) this.agentCallRecords.set(call.id, { name, details: outcome.details });
    const d = outcome.decision;
    if (d?.review && !d.interrupted) this.record({ type: "permission.reviewed", callId: call.id, name, ...d.review });
    if (d && !d.interrupted && !(d.allow && d.by === "mode")) {
      this.record({ type: "permission.decided", callId: call.id, name, decision: d.allow ? "allow" : "deny", by: d.by, ...(d.rule ? { rule: d.rule } : {}), ...(d.feedback ? { feedback: d.feedback } : {}) });
      if (!d.allow && d.by === "user") this.noteRefusal(name, call.args, d.feedback);
    }
    // Its steps cannot be seen from here, so each call counts as one, and news goes with the next result.
    const notes = [await this.keeper.news(0), outcome.isError || signal.aborted ? undefined : await this.keeper.step(signal)].filter((n): n is string => Boolean(n));
    for (const text of notes) this.record({ type: "check.report", text });
    const news = await this.giveNews();
    const content = [outcome.content, notes.length > 0 ? `<fry-check>\n${notes.join("\n\n")}\n</fry-check>` : "", news].filter(Boolean).join("\n\n");
    // The model's next step follows this result, so a waiting message sent just before it is part of that step.
    if (this.offerSteers()) await new Promise((r) => setTimeout(r, STEER_LEAD_MS));
    return { content, ...(outcome.images?.length ? { images: outcome.images } : {}), isError: outcome.isError };
  }

  /** Wait for the user's answer to an agent's request, through the same path as Fry's own tools; in auto mode the guardian looks first. */
  private awaitAgentApproval(request: PermissionRequest, input: PermissionInput, signal: AbortSignal): Promise<Decision> {
    if (checkPermission(input, this.permissionMode, this.effectiveRules()).reviewable) {
      return this.guarded(AGENT_TOOL, request.title, input, () => request.detail, signal, (note) => this.awaitUserForAgent(note ? { ...request, review: note } : request, input, signal));
    }
    return this.awaitUserForAgent(request, input, signal);
  }

  private awaitUserForAgent(request: PermissionRequest, input: PermissionInput, signal: AbortSignal): Promise<Decision> {
    if (signal.aborted) return Promise.resolve({ allow: false, by: "user", interrupted: true });
    return new Promise<Decision>((resolve) => {
      const onAbort = () => this.settleApproval(request.callId, { allow: false, by: "user", interrupted: true });
      this.approvals.set(request.callId, {
        request,
        input,
        resolve: (d) => {
          signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.emit({ type: "permission.requested", sessionId: this.id, request });
      if (this.hooks.has("Notification")) {
        void this.hooks.run("Notification", this.hookPayload({ message: `Fry needs your permission: ${request.title}` })).catch(() => {});
      }
    });
  }

  private lease(id: string): void {
    this.opts.log.acquireLease(id, this.leaseHolder);
    this.leased.add(id);
  }

  close(): void {
    this.isClosed = true;
    this.crew.close();
    for (const id of this.leased) this.opts.log.releaseLease(id, this.leaseHolder);
    this.leased.clear();
    void this.agentBridge?.close();
    this.agentBridge = undefined;
    void this.toolServer?.then((s) => s.close()).catch(() => {});
    this.toolServer = undefined;
    if (this.hooks.has("SessionEnd")) void this.hooks.run("SessionEnd", this.hookPayload({ source: "other" })).catch(() => {});
    // Messages still waiting stay in the log: they are given back when the session is opened again.
    this.inbox = [];
    this.stopWork();
    if (this.jobTimer) clearInterval(this.jobTimer);
    void this.sandbox?.stop();
    closePage(this.state);
    void this.state.exec?.close();
    this.precompute?.controller.abort();
    for (const job of this.state.jobs.values()) {
      if (job.exitCode === undefined) job.kill();
    }
    this.opts.provider.closeSession?.(this.id);
    this.listeners.clear();
  }
}

function denialText(d: Decision): string {
  if (d.by === "user") {
    return d.feedback
      ? `The user declined this call and said: "${d.feedback}"`
      : "The user declined this call. Do not retry it; ask what they would like instead, or take a different approach.";
  }
  // A hook may say itself what to do instead.
  if (d.by === "hook" && d.reason) return d.reason;
  return `${d.reason ?? "This call is not allowed."} Do not look for another way to do the same thing; if the task needs it, say so to the user.`;
}

/** Hook text added to a user message; the TUI hides it, the model reads it. */
function hookContextBlock(parts: string[]): string {
  return `<hook-context>\n${parts.map((p) => p.trim()).join("\n\n")}\n</hook-context>`;
}

function hookFeedbackBlock(event: string, text: string): string {
  return `<hook-feedback event="${event}">\n${text.trim()}\n</hook-feedback>`;
}

const MODE_ORDER: PermissionMode[] = ["plan", "ask", "auto-edit", "auto", "full", UNRESTRICTED];

/** The narrower of two permission modes. */
export function narrowerMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return MODE_ORDER.indexOf(a) <= MODE_ORDER.indexOf(b) ? a : b;
}

function formatK(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

function resolvePathIn(root: string, path: string): string {
  return isAbsolute(path) ? path : join(root, path);
}

function displayPathIn(root: string, path: string): string {
  const rel = relative(root, path);
  return rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}

/** The plan the user approved last, as shown to them. */
function approvedPlan(events: readonly LoggedEvent[]): { plan?: string } {
  const e = visibleEvents(events).findLast((x) => (x.type === "tool.result" && x.name === "propose_plan" && x.details?.approved === true) || ((x.type === "context.compacted" || x.type === "context.handoff") && x.restored.plan !== undefined));
  const plan = e?.type === "tool.result" ? e.details?.plan : e?.type === "context.compacted" || e?.type === "context.handoff" ? e.restored.plan : undefined;
  return typeof plan === "string" ? { plan } : {};
}

function todosFrom(events: readonly LoggedEvent[]): TodoItem[] {
  let todos: TodoItem[] = [];
  for (const e of events) if (e.type === "tool.result" && (e.name === "todo" || e.name === "propose_plan") && Array.isArray(e.details?.todos)) todos = e.details.todos as TodoItem[];
  return todos;
}

function appendDelta(parts: Part[], kind: "text" | "thinking", delta: string): void {
  const last = parts.at(-1);
  if (last && last.type === kind) last.text += delta;
  else parts.push({ type: kind, text: delta });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function titleFrom(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

const NO_NOTES = "Nothing to learn from yet. Fry notes, on this computer only, what you change in the code it wrote and which edits you refuse.";

const ruleText = ({ rule, from }: TasteRule): string => {
  const files = [...new Set(from.map((n) => n.path))];
  return `A rule for AGENTS.md, from ${from.length === 1 ? "one correction" : `${from.length} corrections`} of yours (${files.slice(0, 4).join(", ")}${files.length > 4 ? ", …" : ""}):\n\n  ${rule}\n\n/taste yes adds it, /taste yes <your own words> adds those, /taste no drops it for good.`;
};
