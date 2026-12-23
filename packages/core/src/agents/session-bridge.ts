/**
 * A Fry turn run by an agent backend (Phase 4 §5.3). The agent runs its own loop; Fry
 * streams its updates into the same events its own turns produce, judges its permission
 * requests and file access by Fry's rules, and logs enough to replay, export and resume.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentToolState, LoggedEvent, LoggedEventData, PermissionRequest, TransientEvent, TurnEndReason } from "../events.js";
import { checkPermission, AGENT_TOOL, SEARCH_TOOL, type PermissionInput, type PermissionMode, type PermissionRules, suggestRule } from "../permissions.js";
import { type ModelInfo, modelRef, type Part, type StopReason, type Usage, ZERO_USAGE } from "../provider.js";
import { visibleEvents } from "../context/view.js";
import { renderMemory } from "../instructions.js";
import { projectConversation, steerText } from "../projection.js";
import { agentParts } from "../models/resolve.js";
import { displayPath, isInside, resolvePath } from "../tools/files.js";
import { agentTakesTools, type AgentBackendHost, type AgentBackendSession, type AgentPermissionOption, type AgentPermissionRequest, type AgentPromptBlock, type AgentSpec, type AgentStopReason, type AgentToolsOffer, type AgentUpdate } from "./types.js";

/** What the bridge decides about a permission request, in the session's terms. */
export interface BridgeDecision {
  allow: boolean;
  by: "mode" | "rule" | "user" | "floor" | "hook" | "guardian";
  rule?: string;
  reason?: string;
  feedback?: string;
  interrupted?: boolean;
}

/** The parts of a Session the bridge uses. */
export interface AgentBridgeHost {
  sessionId(): string;
  cwd: string;
  model(): ModelInfo;
  events(): LoggedEvent[];
  record(data: LoggedEventData): void;
  emit(event: TransientEvent): void;
  mode(): PermissionMode;
  rules(): PermissionRules;
  /** Wait for the user through the session's approval path (respond / setMode settle it). */
  ask(request: PermissionRequest, input: PermissionInput, signal: AbortSignal): Promise<BridgeDecision>;
  markRead(path: string): void;
  setTodos(todos: { content: string; status: "pending" | "in_progress" | "completed" }[]): void;
  /** Files never shown to an agent, such as Fry's key file. */
  secretFiles?: readonly string[];
  /**
   * Fry's own tools attached to the session (live control), served for this agent; undefined
   * when there are none. The host records a notice when the agent cannot take them.
   */
  tools?(spec: AgentSpec): Promise<AgentToolsOffer | undefined>;
  redact(text: string): string;
  /** A message sent mid-turn has reached the model: log it as the user's. */
  steered?(id: string): void;
  /** What a subagent that Fry ran for this call used, once it is done. */
  callUsage?(callId: string): Usage | undefined;
  /** What Fry keeps of its own tool, called by the agent, for the receipt. */
  callRecord?(callId: string): { name: string; details: Record<string, unknown> } | undefined;
}

/** ACP tool kind → the Fry kind its permission is judged as. */
export function fryKindOf(acpKind: string): "read" | "write" | "exec" {
  // A fetch reaches the network with whatever the URL carries, so it is asked like a command
  // (Fry's own web_fetch asks per domain), never allowed as a read.
  if (acpKind === "read" || acpKind === "search" || acpKind === "think") return "read";
  if (acpKind === "edit" || acpKind === "delete" || acpKind === "move") return "write";
  return "exec";
}

/** The agent's option for a decision, or undefined to cancel. */
export function chooseOption(options: readonly AgentPermissionOption[], decision: BridgeDecision): string | undefined {
  if (decision.interrupted) return undefined;
  const find = (...kinds: AgentPermissionOption["kind"][]) => {
    for (const k of kinds) {
      const o = options.find((x) => x.kind === k);
      if (o) return o.optionId;
    }
    return undefined;
  };
  if (!decision.allow) return find("reject_once", "reject_always");
  // "Allow for this session" picked by the user is the agent's "allow always"; anything else is once.
  return decision.by === "user" && decision.rule ? find("allow_always", "allow_once") : find("allow_once", "allow_always");
}

interface TurnState {
  signal: AbortSignal;
  /** Text and thinking since the last tool call: one assistant message when it is closed. */
  parts: Part[];
  started: number;
  segmentStart: number;
  firstTokenMs?: number;
  /** Call ids whose latest state is not in the log yet. */
  unlogged: Set<string>;
  tools: Map<string, AgentToolState>;
  usage?: Usage;
}

const MAX_SUMMARY = 6000;

/** Folders under the home directory where agents keep their own notes and plans. */
const AGENT_NOTE_DIRS = [join(".claude", "plans"), join(".claude", "todos")];

export class AgentBridge {
  private backend: AgentBackendSession | undefined;
  private opening: Promise<AgentBackendSession> | undefined;
  private turn: TurnState | undefined;
  private readCounter = 0;
  /**
   * Files the user (or a rule) let the agent change this turn, from its own permission
   * requests. A client-fs write to one of them is not asked about twice; any other write is.
   * `anyFile` is set when an allowed edit request named no files.
   */
  private writeGrants: { paths: Set<string>; anyFile: boolean } = { paths: new Set(), anyFile: false };
  /** Files written through Fry's client fs this turn: those edits went through Fry's checks. */
  private fsWrites = new Set<string>();
  /** Whether the agent is in its own read-only mode; undefined until first set. */
  private agentReadOnly: boolean | undefined;
  private warnedSilentEdit = false;
  /** The agent's own model asked for when its session opened or last changed. */
  private backendModel: string | undefined;
  /** The model the agent last said it uses. */
  reportedModel: string | undefined;
  /** Set when the agent session is new and Fry's conversation so far must be passed on. */
  private needsBriefing = false;
  private memoryBriefed = false;
  /** The tools offered when the agent session opened: a change starts it again, resumed. */
  private backendTools = "";
  /** The agent is a model for Fry: it gets Fry's prompt, tools and context notes. */
  private harness = false;
  /** What a resumed conversation must be told about tools attached since it began. */
  private attachedNote: string | undefined;

  constructor(
    private readonly host: AgentBridgeHost,
    private readonly backends: AgentBackendHost,
  ) {}

  get agentSessionId(): string | undefined {
    return this.backend?.agentSessionId;
  }

  async close(): Promise<void> {
    const backend = this.backend ?? (await this.opening?.catch(() => undefined));
    this.backend = undefined;
    this.opening = undefined;
    await backend?.close().catch(() => {});
  }

  /** Run one turn: the user's message (already logged) goes to the agent. */
  async runTurn(text: string, signal: AbortSignal, followUp = false): Promise<TurnEndReason> {
    const model = this.host.model();
    const ref = modelRef(model);
    const started = performance.now();
    this.host.emit({ type: "assistant.started", sessionId: this.host.sessionId(), model: ref, ts: Date.now() });

    let backend: AgentBackendSession;
    try {
      await this.warming;
      backend = await this.ensureBackend(agentParts(model).agentId, signal, agentParts(model).model);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.host.record({
        type: "assistant.message",
        model: ref,
        parts: [],
        usage: ZERO_USAGE,
        stopReason: signal.aborted ? "aborted" : "error",
        ...(signal.aborted ? {} : { error: message }),
        durationMs: Math.round(performance.now() - started),
      });
      return signal.aborted ? "interrupted" : "error";
    }

    const turn: TurnState = { signal, parts: [], started, segmentStart: started, unlogged: new Set(), tools: new Map() };
    this.turn = turn;
    this.writeGrants = { paths: new Set(), anyFile: false };
    this.fsWrites = new Set();
    // Fry's plan mode puts the agent in its own read-only mode where it has one: some agents
    // edit without asking, so Fry's permission check alone cannot keep them read-only.
    // With Fry's own tools that check is all there is, so nothing needs switching.
    const readOnly = !this.harness && this.host.mode() === "plan";
    if (readOnly !== (this.agentReadOnly ?? false) && backend.setReadOnly) {
      const ok = await backend.setReadOnly(readOnly);
      this.agentReadOnly = readOnly;
      if (!ok && readOnly) {
        this.host.record({ type: "notice", level: "warning", text: `${model.name} has no read-only mode Fry can switch on. It is asked to stay read-only, but may change files without asking; /rewind undoes changes.` });
      }
    }
    let prompt = this.harness ? this.harnessPrompt(text, this.needsBriefing) : this.promptBlocks(text);
    // A note from Fry within the turn is not the user's message: send the note itself, and the
    // message with it only to an agent that had to be started again.
    if (this.harness && followUp) prompt = [...(this.needsBriefing ? prompt : []), { type: "text", text }];
    if (this.harness) this.memoryBriefed = true;
    if (this.attachedNote) {
      prompt = [{ type: "text", text: `<tools-update>\n${this.attachedNote}\n</tools-update>` }, ...prompt];
      this.attachedNote = undefined;
    }
    // A fresh agent session gets the memory snapshot once (Phase 5 §2.3).
    if (!this.memoryBriefed) {
      this.memoryBriefed = true;
      const memory = this.memorySnapshot();
      if (memory) prompt = [{ type: "text", text: memory }, ...prompt];
    }
    if (this.needsBriefing) {
      this.needsBriefing = false;
      const brief = this.briefing(followUp);
      if (brief) prompt = [{ type: "text", text: brief }, ...prompt];
    }
    let result: Awaited<ReturnType<AgentBackendSession["prompt"]>>;
    try {
      result = await backend.prompt(prompt, signal);
    } finally {
      this.turn = undefined;
    }
    if (signal.aborted && result.stopReason !== "error") result = { ...result, stopReason: "cancelled" };

    this.flushTools(turn);
    const stopReason = fryStopReason(result.stopReason);
    const usage = result.usage ?? turn.usage ?? ZERO_USAGE;
    this.host.record({
      type: "assistant.message",
      model: ref,
      parts: turn.parts,
      usage,
      stopReason,
      ...(result.error ? { error: this.host.redact(result.error) } : {}),
      durationMs: Math.round(performance.now() - turn.segmentStart),
      ...(turn.firstTokenMs !== undefined ? { firstTokenMs: turn.firstTokenMs } : {}),
    });
    if (result.stopReason === "max_tokens") this.host.record({ type: "notice", level: "warning", text: 'The agent hit its output limit. Say "continue" for the rest.' });
    if (result.stopReason === "max_turn_requests") this.host.record({ type: "notice", level: "warning", text: 'The agent stopped at its own limit of steps for one turn. Say "continue" to carry on.' });
    if (result.stopReason === "refusal") this.host.record({ type: "notice", level: "warning", text: "The agent declined to continue with this request." });
    if (result.stopReason === "error" && /exited|stopped|not found/i.test(result.error ?? "")) {
      // A dead agent is started again on the next turn, with a briefing.
      await this.close();
    }
    return result.stopReason === "cancelled" ? "interrupted" : result.stopReason === "error" ? "error" : "done";
  }

  /** Add a message to the running turn. False when there is none, or the agent cannot take it. */
  steer(id: string, text: string): boolean {
    if (!this.turn || this.turn.signal.aborted) return false;
    return this.backend?.steer?.(id, [{ type: "text", text: steerText(text) }]) ?? false;
  }

  /**
   * Answer a side question in a conversation of its own, without tools. The running one cannot
   * take it: whatever is said there becomes part of the work.
   */
  async aside(question: string, signal: AbortSignal, bare = false): Promise<{ answer: string; usage: Usage }> {
    const model = this.host.model();
    const { agentId, model: own } = agentParts(model);
    const spec = this.backends.get(agentId);
    if (!spec || !agentTakesTools(spec)) throw new Error(`${spec?.name ?? agentId} cannot answer on the side. Send it as a message, or with /next.`);
    let answer = "";
    const backend = await this.backends.open({
      agentId,
      cwd: this.host.cwd,
      ...(own ? { model: own } : {}),
      // No server and no names: Fry's prompt, and no tools at all.
      tools: { url: "", token: "", names: [], replace: true, prompt: "You are Fry, a coding agent and assistant. You answer a side question about work that goes on elsewhere, from the account of it that you are given." },
      signal,
      callbacks: {
        update: (u) => {
          if (u.type === "text") answer += u.delta;
        },
        requestPermission: async () => "deny",
        readTextFile: async () => {
          throw new Error("A side question reads no files.");
        },
        writeTextFile: async () => {
          throw new Error("A side question writes no files.");
        },
      },
    });
    try {
      const account = bare ? "" : this.briefing(true);
      const result = await backend.prompt([{ type: "text", text: account ? `${account}\n\n${question}` : question }], signal);
      if (result.stopReason === "error") throw new Error(result.error ?? `${spec.name} could not answer.`);
      return { answer: answer.trim(), usage: result.usage ?? ZERO_USAGE };
    } finally {
      await backend.close().catch(() => {});
    }
  }

  // ── backend lifecycle ──────────────────────────────────────────

  /** Open the agent ahead of the first message. A message sent meanwhile waits for it, and starts no second one. */
  async warm(): Promise<void> {
    const { agentId, model } = agentParts(this.host.model());
    this.warming = this.ensureBackend(agentId, new AbortController().signal, model).then(
      () => {},
      // Said when a message needs it.
      () => {},
    );
    await this.warming;
    this.warming = undefined;
  }

  private warming: Promise<void> | undefined;

  private async ensureBackend(agentId: string, signal: AbortSignal, model?: string): Promise<AgentBackendSession> {
    const spec = this.backends.get(agentId);
    const tools = spec ? await this.host.tools?.(spec) : undefined;
    const toolsKey = tools ? `${tools.replace ? "fry" : ""}\u0000${tools.names.join(",")}\u0000${tools.prompt ?? ""}` : "";
    if (this.backend?.agentId === agentId && toolsKey !== this.backendTools) {
      // claude reads its MCP servers when it starts: start it again on the same conversation.
      await this.close();
    }
    if (this.backend?.agentId === agentId) {
      if (model !== this.backendModel) {
        const ok = (await this.backend.setModel?.(model)) ?? false;
        if (ok) {
          this.backendModel = model;
          this.reportedModel = undefined;
        } else {
          this.host.record({ type: "notice", level: "warning", text: `${this.backends.get(agentId)?.name ?? agentId} could not switch to ${model ?? "its default model"}; it keeps ${this.backendModel ?? "its default model"}.` });
          this.backendModel = model;
        }
      }
      return this.backend;
    }
    if (this.backend) await this.close();
    this.backendModel = model;
    this.reportedModel = undefined;
    if (!spec) throw new Error(`There is no agent called "${agentId}". See \`fry agents\`.`);
    const events = this.host.events();
    const logged = events.findLast((e) => e.type === "agent.session" && e.agent === agentId);
    this.harness = tools?.replace === true;
    // A conversation the agent ran with its own prompt cannot go on under Fry's, nor the other way round.
    const resume = logged?.type === "agent.session" && (logged.harness === "fry") === this.harness ? logged.agentSessionId : undefined;
    this.opening = this.backends.open({
      agentId,
      cwd: this.host.cwd,
      ...(resume ? { resume } : {}),
      ...(model ? { model } : {}),
      ...(tools ? { tools } : {}),
      signal,
      callbacks: {
        update: (u) => this.onUpdate(u),
        requestPermission: (r) => this.onPermission(agentId, spec.name, r),
        readTextFile: (p, line, limit) => this.readFile(spec.name, p, line, limit),
        writeTextFile: (p, content) => this.writeFile(spec.name, p, content),
      },
    });
    let backend: AgentBackendSession;
    try {
      backend = await this.opening;
    } finally {
      this.opening = undefined;
    }
    this.backend = backend;
    this.backendTools = toolsKey;
    this.attachedNote = resume && backend.agentSessionId === resume ? tools?.attached : undefined;
    // A resumed agent session already had the memory snapshot; a fresh one gets it.
    this.memoryBriefed = backend.agentSessionId === resume;
    if (backend.agentSessionId !== resume) {
      this.host.record({ type: "agent.session", agent: agentId, agentSessionId: backend.agentSessionId, ...(this.harness ? { harness: "fry" as const } : {}) });
      // A fresh agent session knows nothing of the conversation so far.
      this.needsBriefing = visibleEvents(events).some((e) => e.type === "assistant.message" || e.type === "context.compacted" || e.type === "context.handoff");
    }
    return backend;
  }

  // ── updates ────────────────────────────────────────────────────

  private onUpdate(update: AgentUpdate): void {
    const turn = this.turn;
    if (!turn) return;
    const sessionId = this.host.sessionId();
    switch (update.type) {
      case "text":
      case "thinking": {
        turn.firstTokenMs ??= Math.round(performance.now() - turn.started);
        const last = turn.parts.at(-1);
        if (last && last.type === update.type) last.text += update.delta;
        else turn.parts.push({ type: update.type, text: update.delta });
        this.host.emit({ type: "assistant.delta", sessionId, kind: update.type, text: update.delta });
        break;
      }
      case "steered":
        if (turn.parts.length > 0) this.closeSegment(turn);
        this.host.steered?.(update.id);
        break;
      case "tool": {
        const { type: _t, ...state } = update;
        const isNew = !turn.tools.has(state.callId);
        // Text before a new tool call is a reply of its own, so the transcript keeps the order.
        if (isNew && turn.parts.length > 0) this.closeSegment(turn);
        turn.tools.set(state.callId, state);
        turn.unlogged.add(state.callId);
        this.host.emit({ type: "agent.tool.progress", sessionId, tool: state });
        if (state.status === "completed" || state.status === "failed") this.logTool(turn, state.callId);
        if (state.status === "completed") this.noticeSilentEdit(state);
        break;
      }
      case "plan": {
        const todos = update.entries.map((e) => ({ content: e.content, status: e.status }));
        this.host.setTodos(todos);
        this.host.emit({ type: "todo.updated", sessionId, todos });
        break;
      }
      case "usage":
        turn.usage = update.usage;
        break;
      case "model":
        this.reportedModel = update.model;
        if (this.backend) this.host.emit({ type: "agent.model", sessionId, agent: this.backend.agentId, model: update.model });
        break;
    }
  }

  /**
   * An agent that edits a file without asking Fry first (its own settings allow it) is outside
   * Fry's permission check. Say so once per session, in the modes where Fry would have asked.
   */
  private noticeSilentEdit(state: { kind: string; locations?: { path: string }[]; title: string }): void {
    if (this.warnedSilentEdit || fryKindOf(state.kind) !== "write") return;
    const mode = this.host.mode();
    if (mode !== "ask" && mode !== "plan") return;
    // An agent's own notes, such as the plan claude writes in its plan mode, are not edits.
    const own = AGENT_NOTE_DIRS.map((d) => join(homedir(), d));
    const paths = (state.locations ?? []).map((l) => resolvePath(this.host.cwd, l.path)).filter((p) => !own.some((d) => isInside(d, p)));
    if (paths.length === 0 && (state.locations ?? []).length > 0) return;
    const asked = this.writeGrants.anyFile || paths.some((p) => this.writeGrants.paths.has(p) || this.fsWrites.has(p));
    if (asked) return;
    this.warnedSilentEdit = true;
    const what = paths.length > 0 ? paths.map((p) => displayPath(this.host.cwd, p)).join(", ") : state.title;
    const undo = paths.length > 0 && paths.every((p) => isInside(this.host.cwd, p)) ? "/rewind undoes the change." : "Fry's checkpoints cover only this folder, so /rewind cannot undo that.";
    this.host.record({
      type: "notice",
      level: "warning",
      text: `The agent changed ${what} without asking Fry first: its own settings allow edits, so Fry's ${mode} mode could not stop it. ${undo}`,
    });
  }

  private logTool(turn: TurnState, callId: string): void {
    const state = turn.tools.get(callId);
    if (!state || !turn.unlogged.delete(callId)) return;
    const content = state.content?.map((c) => (c.type === "text" ? { type: "text" as const, text: this.host.redact(c.text) } : c));
    const usage = this.host.callUsage?.(callId);
    const fry = this.host.callRecord?.(callId);
    this.host.record({ type: "agent.tool", ...state, ...(content ? { content } : {}), ...(usage ? { usage } : {}), ...(fry ? { fry } : {}) });
  }

  private flushTools(turn: TurnState): void {
    for (const id of [...turn.unlogged]) this.logTool(turn, id);
  }

  /** Log the text so far as one reply, with the calls that follow it after. */
  private closeSegment(turn: TurnState): void {
    this.flushTools(turn);
    const now = performance.now();
    this.host.record({
      type: "assistant.message",
      model: modelRef(this.host.model()),
      parts: turn.parts,
      usage: ZERO_USAGE,
      stopReason: "toolUse",
      durationMs: Math.round(now - turn.segmentStart),
      ...(turn.firstTokenMs !== undefined ? { firstTokenMs: turn.firstTokenMs } : {}),
    });
    turn.parts = [];
    turn.segmentStart = now;
    delete turn.firstTokenMs;
    this.host.emit({ type: "assistant.started", sessionId: this.host.sessionId(), model: modelRef(this.host.model()), ts: Date.now() });
  }

  // ── permissions ────────────────────────────────────────────────

  private async onPermission(agentId: string, name: string, request: AgentPermissionRequest): Promise<string | undefined> {
    const signal = this.turn?.signal ?? AbortSignal.abort();
    if (signal.aborted) return undefined;
    const kind = fryKindOf(request.kind);
    const subject = `${agentId}:${request.kind}`;
    const paths = (request.locations ?? []).map((l) => resolvePath(this.host.cwd, l.path));
    // With Fry as the harness, claude's search stands in for Fry's own and is judged as that.
    const search = this.harness ? request.search : undefined;
    const input: PermissionInput =
      search !== undefined
        ? { tool: SEARCH_TOOL, kind: "read", subject: search, paths: [], root: this.host.cwd }
        : {
            tool: AGENT_TOOL,
            kind,
            subject,
            paths,
            root: this.host.cwd,
            ...(request.kind === "execute" && request.detail ? { command: request.detail } : {}),
          };
    const verdict = checkPermission(input, this.host.mode(), this.host.rules());
    let decision: BridgeDecision;
    if (search !== undefined && this.host.redact(search) !== search) {
      decision = { allow: false, by: "mode", reason: "The query contains a secret Fry keeps." };
    } else if (verdict.decision === "ask") {
      const pending: PermissionRequest = {
        callId: request.callId,
        tool: input.tool,
        title: search !== undefined ? `Search the web: ${search}` : `[${name}] ${request.title}`,
        ...(request.detail ? { detail: request.detail } : {}),
        suggestedRule: search !== undefined ? SEARCH_TOOL : suggestRule(AGENT_TOOL, kind, subject),
        agent: { id: agentId, options: request.options },
      };
      decision = await this.host.ask(pending, input, signal);
    } else {
      decision = {
        allow: verdict.decision === "allow",
        by: verdict.by,
        ...(verdict.rule ? { rule: verdict.rule } : {}),
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      };
    }
    if (decision.allow && kind === "write") {
      for (const p of paths) this.writeGrants.paths.add(p);
      if (paths.length === 0) this.writeGrants.anyFile = true;
    }
    if (!decision.interrupted && !(decision.allow && decision.by === "mode")) {
      this.host.record({
        type: "permission.decided",
        callId: request.callId,
        name: `agent/${agentId}`,
        decision: decision.allow ? "allow" : "deny",
        by: decision.by,
        ...(decision.rule ? { rule: decision.rule } : {}),
        ...(decision.feedback ? { feedback: decision.feedback } : {}),
      });
    }
    return chooseOption(request.options, decision);
  }

  // ── client file access ─────────────────────────────────────────

  private async checkFile(agentName: string, path: string, kind: "read" | "write"): Promise<string> {
    const cwd = this.host.cwd;
    const abs = resolvePath(cwd, path);
    const shown = displayPath(cwd, abs);
    if (this.host.secretFiles?.some((s) => resolvePath(cwd, s) === abs)) throw new Error(`Blocked: ${shown} holds Fry's secrets.`);
    const tool = kind === "read" ? "read" : "write";
    const input: PermissionInput = { tool, kind, subject: shown, paths: [abs], root: cwd };
    const verdict = checkPermission(input, this.host.mode(), this.host.rules());
    if (verdict.decision === "deny") throw new Error(verdict.reason ?? `Fry does not allow ${kind === "read" ? "reading" : "writing"} ${shown}.`);
    // Inside the folder, a read needs no approval, and a write needs none only when the user
    // already allowed the agent's own request to change that file this turn. Agents that
    // write without asking first (some do) get Fry's approval prompt instead.
    const inside = isInside(cwd, abs);
    const covered = inside && (kind === "read" || this.writeGrants.paths.has(abs) || this.writeGrants.anyFile);
    if (verdict.decision === "ask" && (!covered || verdict.by === "rule")) {
      const signal = this.turn?.signal ?? AbortSignal.abort();
      const callId = `agent-fs-${++this.readCounter}`;
      const decision = await this.host.ask(
        {
          callId,
          tool,
          title: `${agentName} wants to ${kind} ${shown}`,
          suggestedRule: suggestRule(tool, kind, shown),
        },
        input,
        signal,
      );
      if (!decision.interrupted && !(decision.allow && decision.by === "mode")) {
        this.host.record({
          type: "permission.decided",
          callId,
          name: tool,
          decision: decision.allow ? "allow" : "deny",
          by: decision.by,
          ...(decision.rule ? { rule: decision.rule } : {}),
          ...(decision.feedback ? { feedback: decision.feedback } : {}),
        });
      }
      if (!decision.allow) throw new Error(decision.interrupted ? "Interrupted by the user." : `The user declined: ${kind} ${shown}.`);
    }
    return abs;
  }

  private async readFile(agentName: string, path: string, line?: number, limit?: number): Promise<string> {
    const abs = await this.checkFile(agentName, path, "read");
    const text = await readFile(abs, "utf8");
    this.host.markRead(abs);
    if (line === undefined && limit === undefined) return text;
    const lines = text.split("\n");
    const start = Math.max((line ?? 1) - 1, 0);
    return lines.slice(start, limit !== undefined ? start + limit : undefined).join("\n");
  }

  private async writeFile(agentName: string, path: string, content: string): Promise<void> {
    const abs = await this.checkFile(agentName, path, "write");
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
    this.fsWrites.add(abs);
    this.host.markRead(abs);
  }

  // ── prompt content ─────────────────────────────────────────────

  /** The user's text, with `@path` attachments (as the TUI adds them) sent as resources. */
  private promptBlocks(text: string): AgentPromptBlock[] {
    const { body, files } = splitFileBlocks(text);
    const blocks: AgentPromptBlock[] = [{ type: "text", text: body }];
    for (const f of files) blocks.push({ type: "resource", uri: `file://${resolvePath(this.host.cwd, f.path)}`, text: f.text });
    return blocks;
  }

  /**
   * The message as Fry's own loop would send it: with the environment, instruction files, finished
   * jobs and "!" commands noted since the last message. A fresh agent session gets the current
   * environment and instructions again, whenever they were noted.
   */
  private harnessPrompt(text: string, fresh: boolean): AgentPromptBlock[] {
    const events = this.host.events();
    const now = events.findLastIndex((e) => e.type === "user.message");
    const before = events.slice(0, now).findLastIndex((e) => e.type === "user.message" && !e.steer);
    const recent = events.slice(before + 1, now);
    const notes = fresh ? events.slice(0, before + 1).filter((e) => e.type === "context.snapshot" || e.type === "context.instructions") : [];
    const message = events[now];
    if (!message) return [{ type: "text", text }];
    const sent = projectConversation([...notes, ...recent, message], this.host.cwd).at(-1);
    return [{ type: "text", text: sent?.role === "user" ? sent.text : text }];
  }

  private memorySnapshot(): string | undefined {
    const event = this.host.events().find((e) => e.type === "context.instructions" && !e.update);
    const files = event?.type === "context.instructions" ? event.files.filter((f) => f.kind === "memory") : [];
    return files.length > 0 ? renderMemory(files) : undefined;
  }

  /** A short account of the conversation so far, for an agent session that starts fresh. */
  private briefing(all = false): string | undefined {
    const events = visibleEvents(this.host.events());
    const lines: string[] = [];
    let summary: string | undefined;
    // Leave out the message being sent now: it is the last user message.
    const lastUser = all ? -1 : events.findLastIndex((e) => e.type === "user.message" && !e.steer);
    events.slice(0, lastUser < 0 ? events.length : lastUser).forEach((e) => {
      if (e.type === "context.compacted" || e.type === "context.handoff") {
        summary = e.summary;
        lines.length = 0;
      } else if (e.type === "user.message") lines.push(`User: ${clip(splitFileBlocks(e.text).body, 800)}`);
      else if (e.type === "assistant.message") {
        const reply = e.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
        if (reply) lines.push(`Assistant: ${clip(reply, 800)}`);
      } else if (e.type === "agent.tool" && (e.status === "completed" || e.status === "failed")) lines.push(`(tool: ${e.title} — ${e.status})`);
    });
    if (!summary && lines.length === 0) return undefined;
    let recent = lines.join("\n");
    if (recent.length > MAX_SUMMARY) recent = `…\n${recent.slice(-MAX_SUMMARY)}`;
    return [
      "<earlier-conversation>",
      "This conversation started earlier, with another assistant or session. What happened so far, for context:",
      ...(summary ? [clip(summary, MAX_SUMMARY)] : []),
      ...(recent ? [recent] : []),
      "</earlier-conversation>",
    ].join("\n");
  }
}

function clip(text: string, n: number): string {
  const t = text.trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

const FILE_BLOCK_START = '\n\n<file path="';

/** Split off the `<file path="…">` blocks the TUI appends for `@path` mentions. */
export function splitFileBlocks(full: string): { body: string; files: { path: string; text: string }[] } {
  const start = full.indexOf(FILE_BLOCK_START);
  if (start < 0) return { body: full, files: [] };
  const files: { path: string; text: string }[] = [];
  for (const block of full.slice(start + 2).split(/\n\n(?=<file path=")/)) {
    const m = /^<file path="([^"\n]*)">\n([\s\S]*)\n<\/file>(\n\n<hook-context>[\s\S]*)?$/.exec(block);
    if (!m) return { body: full, files: [] };
    files.push({ path: m[1]!.replace(/&quot;/g, '"'), text: m[2]! });
    if (m[3]) return { body: `${full.slice(0, start)}${m[3]}`, files };
  }
  return { body: full.slice(0, start), files };
}

function fryStopReason(r: AgentStopReason): StopReason {
  switch (r) {
    case "end_turn":
    case "max_turn_requests":
    case "refusal":
      return "stop";
    case "max_tokens":
      return "length";
    case "cancelled":
      return "aborted";
    default:
      return "error";
  }
}
