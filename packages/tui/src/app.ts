import { closeSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  type CommandInfo,
  type Effort,
  type EventLog,
  expandCommand,
  type LoggedEvent,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionRequest,
  type Session,
  type SessionEvent,
  type SkillInfo,
  shortId,
  skillCommandText,
  splitWords,
  type WorkflowEvent,
  type WorkflowRun,
} from "@fry/core";
import { type AgentSpec, agentParts, agentRecipe, type InstallPlan, installPlan, type MemoryStore, providerRecipe, shellText } from "@fry/core";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { CONTEXT_COMMANDS, runContextCommand } from "./context-commands.js";
import {
  CombinedAutocompleteProvider,
  type Component,
  Container,
  Editor,
  Key,
  matchesKey,
  type SelectItem,
  type Terminal,
  type TUI,
  isViewportTUI,
  ScrollView,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
} from "@earendil-works/pi-tui";
import { type ApprovalAnswer, ApprovalPanel } from "./approval.js";
import { Banner } from "./banner.js";
import { copyToClipboard } from "./clipboard.js";
import { attachmentBlock, MODE_DESCRIPTIONS, modeBadge, type NoticeLevel, NoticeView, StatusBar, splitAttachments, WorkingIndicator } from "./components.js";
import { Picker, SecretPrompt } from "./picker.js";
import { formatCost, formatPercent, formatTokens, modelLabel, prettyModel, relativeTime, shortenPath } from "./format.js";
import { Theme } from "./theme.js";
import { TodoPanel, todoLine } from "./todos.js";
import { TranscriptBuilder } from "./transcript.js";
import { WorkflowPanel } from "./workflow.js";

/** What /gateway needs from the CLI (Phase 5 §6). */
export interface GatewayControl {
  status(): { running: boolean; detail: string };
  pending(): { code: string; name: string; platform: string; minutesLeft: number }[];
  allowed(): { name: string; platform: string; owner: boolean }[];
  /** Approve a pairing code; returns what to tell the user. Throws for an unknown or expired code. */
  approve(code: string): string;
  hasToken(): boolean;
  /** Check a Telegram bot token with Telegram and save it; resolves with the bot's username. */
  connect(token: string): Promise<string>;
}

export interface ChatAppOptions {
  terminal: Terminal;
  session: Session;
  provider: ModelProvider;
  log: EventLog;
  version: string;
  cwd: string;
  /** Start a fresh session with the given model, for /new. */
  newSession: (model: ModelInfo) => Session;
  /** Open an existing session, for /sessions. */
  openSession: (id: string, model: ModelInfo) => Session;
  /** Shown under the banner, e.g. "no API key found: using the demo model". */
  notice?: string;
  theme?: Theme;
  /** Keys that would approve a tool call are ignored this long after the prompt appears. */
  approvalDelayMs?: number;
  /** Prompt templates run as /name (from .fry/commands, .claude/commands and built-ins). */
  commands?: readonly CommandInfo[];
  /** Skills the user can start as /name. */
  skills?: readonly SkillInfo[];
  /** Text for /extensions: what was loaded, from where, and what was skipped. */
  extensionsReport?: () => string;
  /** Workflows the user can run with /workflow. */
  workflows?: WorkflowLauncher;
  /** Manager mode and goal mode: /delegate and /goal (Phase 4). */
  delegate?: DelegateLauncher;
  /** The text /agents shows: agents Fry can drive and how to install the rest. */
  agentsReport?: () => string;
  /** A getting-started line under the banner, shown only while the demo model is in use. */
  hint?: string;
  /** Called when the user picks another model, so the CLI can remember it for next time. */
  onModelChange?: (ref: string) => void;
  /** Every agent Fry knows, installed or not, for /model. */
  agents?: () => AgentSpec[];
  /** Look at PATH again after an install, so a new agent shows up at once. */
  refreshAgents?: () => void;
  /** What Fry remembers (Phase 5 §2), for /memory. */
  memory?: MemoryStore;
  /** The gateway's setup and pairing, for /gateway (Phase 5 §6). */
  gateway?: GatewayControl;
  /**
   * Runs a setup command (an install, an agent's own login) with the terminal handed over to
   * it. Tests pass their own; by default the command is spawned with inherited stdio.
   */
  runCommand?: (command: string[], cwd: string) => Promise<number>;
  /** How packages are installed for this user (npm, no sudo); tests pass their own. */
  installPlan?: (packages: string[]) => InstallPlan;
  /** An agent's own models, for the second level of /model. May start the agent briefly. */
  agentModels?: (agentId: string) => Promise<{ id: string; name?: string; description?: string }[]>;
  /**
   * Saves an API key typed into /model, so a provider can be set up without leaving Fry.
   * Returns where it was saved. Keys are read again on every request, so it works at once.
   */
  saveKey?: (provider: string, key: string) => string;
  /**
   * Use the whole terminal (the alternate screen): the conversation scrolls in its own area and
   * the input stays at the bottom. Off by default here; the fry command turns it on.
   */
  fullscreen?: boolean;
}

/** What the TUI needs to list and start workflows; the CLI builds it from the session's options. */
/** What /delegate and /goal need from the CLI. */
export interface DelegateLauncher {
  delegate(line: string, session: { model: ModelInfo; mode: PermissionMode }): Promise<{ run: WorkflowRun; name: string } | { message: string }>;
  goal(line: string, session: { model: ModelInfo; mode: PermissionMode }): Promise<{ run: WorkflowRun; name: string }>;
  lastBoard(): string[] | undefined;
}

export interface WorkflowLauncher {
  list(): { name: string; description?: string; kind: string }[];
  /** Start a workflow by name, or resume a run by id. Throws with a readable message on bad input. */
  start(target: string, inputs: Record<string, unknown>, opts: { resume: boolean; session: Session }): Promise<{ run: WorkflowRun; name: string }>;
}

/** What /init asks the model to do. */
const INIT_PROMPT = `Look through this project and write an AGENTS.md file at its root for future coding agents. Cover: what the project is, how it is laid out, how to build, test and lint it (the exact commands), code style and conventions you can see, and anything surprising. Keep it short and factual, under about 80 lines; do not invent anything you cannot confirm from the files. If an AGENTS.md or CLAUDE.md already exists, read it and improve it instead of starting over.`;

const EFFORTS: Effort[] = ["off", "low", "medium", "high", "max"];

const COMMANDS = [
  { name: "help", description: "Show commands and keys" },
  { name: "model", description: "Pick a model, or /model <name>", argumentHint: "<name>" },
  { name: "effort", description: "Reasoning effort: off, low, medium, high, max", argumentHint: "<level>" },
  { name: "new", description: "Start a new session" },
  { name: "sessions", description: "Open a recent session" },
  { name: "usage", description: "Tokens, cache and cost for this session" },
  { name: "mode", description: "Permission mode: ask, auto-edit, full, plan", argumentHint: "<mode>" },
  { name: "todos", description: "Show the task list" },
  { name: "init", description: "Write an AGENTS.md describing this project" },
  { name: "thinking", description: "Show or hide the model's thinking" },
  { name: "extensions", description: "Skills, commands, agents, hooks and MCP servers that were loaded" },
  { name: "workflow", description: "Run a workflow: /workflow <name> key=value …, or list them", argumentHint: "<name> [key=value …]" },
  { name: "delegate", description: "Hand a goal to agents in git worktrees; verify, then merge what passes", argumentHint: "<goal> [--agents a,b] [--check cmd]" },
  { name: "goal", description: "Keep working until a goal is met: /goal <condition> [--check cmd] [--max n]", argumentHint: "<condition>" },
  { name: "agents", description: "Set up coding agents: install, sign in, choose one as the model" },
  { name: "memory", description: "What Fry remembers; /memory edit [user|memory|project|soul] opens a file" },
  { name: "remember", description: "Save something for future sessions: /remember <text>" },
  { name: "gateway", description: "Chat with Fry from Telegram: connect a bot, approve people" },
  { name: "exit", description: "Quit Fry" },
  ...CONTEXT_COMMANDS,
];

/** The interactive chat screen. All state comes from session events; the UI only draws them. */
export class ChatApp {
  private readonly opts: ChatAppOptions;
  private readonly theme: Theme;
  private readonly tui: TUI;
  private readonly banner: Banner;
  private readonly transcript = new Container();
  /** Full screen only: the banner and transcript, scrolled as one. */
  private readonly history = new Container();
  private readonly working: WorkingIndicator;
  private readonly todos: TodoPanel;
  private readonly workflowPanel: WorkflowPanel;
  private workflow?: { run: WorkflowRun; name: string; off: () => void };
  /** Holds the editor, or the approval panel while a tool call waits for approval. */
  private readonly inputSlot = new Container();
  private readonly editor: Editor;
  private readonly approval: ApprovalPanel;
  private readonly status: StatusBar;
  private session: Session;
  private builder: TranscriptBuilder;
  private approvals: PermissionRequest[] = [];
  private unsubscribe?: () => void;
  private ticker?: NodeJS.Timeout;
  /** A picker or prompt open in place of the input box. */
  private panel?: Component;
  /** The model an agent backend last said it uses, for the status line. */
  private agentReported?: { agent: string; model: string };
  private showThinking = false;
  private lastCtrlC = 0;
  private exit?: () => void;

  constructor(opts: ChatAppOptions) {
    this.opts = opts;
    this.session = opts.session;
    this.theme = opts.theme ?? new Theme();
    this.tui = opts.fullscreen
      ? new TuiAltScreen(opts.terminal, false, undefined, {
          mouse: true,
          wheelScrollLines: "auto",
          copySelection: (text) => copyToClipboard(text, (data) => opts.terminal.write(data)),
          scrollToEndIndicator: () => this.theme.fg("accent", " ↓ new output · click or End to follow "),
        })
      : new TuiMainScreen(opts.terminal);
    this.banner = new Banner(this.theme, {
      version: opts.version,
      model: this.modelText(),
      cwd: shortenPath(opts.cwd),
      session: shortId(this.session.id),
      ...(opts.notice ? { notice: opts.notice } : {}),
      ...(opts.hint && this.session.model.provider === "demo" ? { hint: opts.hint } : {}),
    });
    this.working = new WorkingIndicator(this.theme);
    this.todos = new TodoPanel(this.theme);
    this.workflowPanel = new WorkflowPanel(this.theme);
    this.status = new StatusBar(this.theme);
    this.builder = this.newBuilder();
    this.editor = new Editor(this.tui, {
      borderColor: (s) => this.theme.fg("faint", s),
      selectList: this.theme.selectList(),
    }, { paddingX: 1 });
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(this.allCommands(), opts.cwd));
    this.editor.onSubmit = (text) => this.submit(text);
    this.approval = new ApprovalPanel(this.theme, { armDelayMs: opts.approvalDelayMs ?? 300 });
    this.approval.onDecision = (callId, answer) => this.decide(callId, answer);
    this.inputSlot.addChild(this.editor);

    if (isViewportTUI(this.tui)) {
      // Full screen: the banner and conversation scroll; everything from the working line down
      // stays pinned at the bottom of the window.
      const history = this.history;
      history.addChild(this.banner);
      history.addChild(this.transcript);
      this.tui.setLayoutRoot(
        new VStack([
          { component: new ScrollView(history, { follow: "end", primary: true, overscroll: "chain", scrollbar: "auto" }), basis: 0, grow: 1, minSize: 1 },
          { component: new VStack([this.working, this.todos, this.workflowPanel, this.inputSlot, this.status]), basis: "auto", shrink: 1, minSize: 3 },
        ]),
      );
    } else {
      this.tui.addChild(this.banner);
      this.tui.addChild(this.transcript);
      this.tui.addChild(this.working);
      this.tui.addChild(this.todos);
      this.tui.addChild(this.workflowPanel);
      this.tui.addChild(this.inputSlot);
      this.tui.addChild(this.status);
    }
    this.tui.setFocus(this.editor);
    this.tui.addInputListener((data) => this.handleKey(data));
  }

  /** Show a note in the transcript, e.g. from an MCP server that failed to start. Not logged. */
  showNotice(level: NoticeLevel, text: string): void {
    this.notice(level, text);
  }

  /** Number of full-screen redraws so far; differential frames do not count. */
  get fullRedraws(): number {
    return this.tui.fullRedraws;
  }

  /** The transcript as drawn at a given width; used to check that replay matches the live view. */
  transcriptLines(width: number): string[] {
    return [...this.transcript.render(width)];
  }

  /** Start the UI. Resolves when the user quits. */
  run(): Promise<void> {
    this.attach(this.session);
    this.tui.start();
    return new Promise((resolve) => {
      this.exit = resolve;
    });
  }

  /**
   * Submit text as if typed. Used by tests and by `fry "prompt"` to send a first message.
   * "/name" runs a command, "!command" runs a shell command without the model, and each
   * "@path" naming a file in the working directory attaches that file to the message.
   */
  submit(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.editor.addToHistory(trimmed);
    if (trimmed.startsWith("/")) {
      void this.command(trimmed);
      return;
    }
    if (trimmed.startsWith("!")) {
      void this.shell(trimmed.slice(1));
      return;
    }
    const { text: message, read } = this.withAttachments(trimmed);
    this.session.markRead(read);
    void this.session.prompt(message);
  }

  /** Built-in commands, then the user's commands and skills that do not clash with them. */
  private allCommands(): { name: string; description: string; argumentHint?: string }[] {
    const taken = new Set(COMMANDS.map((c) => c.name));
    const out: { name: string; description: string; argumentHint?: string }[] = [...COMMANDS];
    for (const c of this.opts.commands ?? []) {
      if (taken.has(c.name)) continue;
      taken.add(c.name);
      out.push({ name: c.name, description: c.description ?? "Custom command", ...(c.argumentHint ? { argumentHint: c.argumentHint } : {}) });
    }
    for (const s of this.opts.skills ?? []) {
      if (taken.has(s.name)) continue;
      taken.add(s.name);
      out.push({ name: s.name, description: `Skill: ${s.description.slice(0, 80)}` });
    }
    return out;
  }

  /**
   * Send a command or skill prompt. The transcript shows what was typed; the model also gets
   * the expansion, and any @files the expansion names.
   */
  private sendExpanded(typed: string, name: string, expanded: string): void {
    const { text: withFiles, read } = this.withAttachments(expanded);
    const files = withFiles.slice(expanded.length);
    this.session.markRead(read);
    void this.session.prompt(`${typed}\n\n<command-expansion name="${name}">\n${expanded}\n</command-expansion>${files}`);
  }

  stop(): void {
    this.workflow?.run.abort();
    this.stopTicker();
    this.unsubscribe?.();
    this.session.close();
    // Leaving full screen prints the final layout to the normal screen: keep it to the conversation.
    if (isViewportTUI(this.tui)) this.tui.setLayoutRoot(this.history);
    this.tui.stop();
    this.exit?.();
  }

  // ── session wiring ─────────────────────────────────────────────

  private newBuilder(): TranscriptBuilder {
    return new TranscriptBuilder(this.theme, this.transcript, { showThinking: () => this.showThinking });
  }

  private attach(session: Session): void {
    this.unsubscribe?.();
    this.session = session;
    this.agentReported = undefined;
    this.transcript.clear();
    this.builder = this.newBuilder();
    for (const event of session.events()) this.builder.logged(event);
    this.builder.finishReplay();
    this.approvals = [...(session.pendingApprovals ?? [])];
    this.syncInput();
    this.updateTodos();
    this.banner.update({ model: this.modelText(), session: shortId(session.id) });
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
    this.refreshStatus();
    this.setTitle();
    this.tui.requestRender();
  }

  private onEvent(event: SessionEvent): void {
    // Every logged event goes to the same builder a replay uses, so both draw the same lines.
    if (isLogged(event)) this.builder.logged(event);
    switch (event.type) {
      case "user.message":
        this.working.setQueued(this.queuedTexts());
        this.setTitle();
        break;
      case "assistant.started":
        this.builder.assistantStarted();
        // One indicator for the whole turn: it keeps its clock across steps.
        if (!this.working.running) this.working.start();
        this.startTicker();
        break;
      case "assistant.delta":
        this.builder.assistantDelta(event.kind, event.text);
        this.working.progress(event.kind, event.text.length);
        break;
      case "assistant.message":
        this.refreshStatus();
        break;
      case "turn.step":
        this.working.setStep(event.step);
        break;
      case "tool.pending":
        this.builder.toolPending(event.callId, event.name);
        this.startTicker();
        break;
      case "tool.started":
        this.builder.toolStarted(event.call);
        this.startTicker();
        break;
      case "tool.progress":
        this.builder.toolProgress(event.callId, event.text);
        break;
      case "shell.started":
        this.builder.shellStarted(event.command);
        this.startTicker();
        break;
      case "shell.progress":
        this.builder.shellProgress(event.text);
        break;
      case "tool.result":
        if (event.name === "todo") this.updateTodos();
        break;
      case "agent.model":
        this.agentReported = { agent: event.agent, model: event.model };
        this.banner.update({ model: this.modelText() });
        this.refreshStatus();
        break;
      case "agent.tool.progress":
        this.builder.agentTool(event.tool);
        if (!this.working.running) this.working.start();
        this.startTicker();
        break;
      case "todo.updated":
        this.updateTodos();
        break;
      case "model.fallback":
        this.refreshStatus();
        break;
      case "permission.requested":
        if (!this.approvals.some((r) => r.callId === event.request.callId)) this.approvals.push(event.request);
        this.builder.awaitingApproval(event.request.callId, true);
        this.syncInput();
        break;
      case "permission.resolved":
        this.removeApproval(event.callId);
        break;
      case "turn.queued":
        this.working.setQueued(this.queuedTexts());
        break;
      case "turn.idle":
        if (!this.workflow) {
          this.working.stop();
          this.stopTicker();
        }
        // Approvals of a running workflow outlive the chat turn.
        if (this.approvals.some((r) => !this.isWorkflowApproval(r.callId))) {
          this.approvals = this.approvals.filter((r) => this.isWorkflowApproval(r.callId));
          this.syncInput();
        }
        this.updateTodos();
        this.refreshStatus();
        break;
      case "model.changed":
        this.agentReported = undefined;
        this.opts.onModelChange?.(event.model);
        this.banner.update({ model: this.modelText(), ...(this.session.model.provider !== "demo" ? { hint: undefined } : {}) });
        this.refreshStatus();
        break;
      case "mode.changed":
        this.refreshStatus();
        break;
      // Notices are logged events: the transcript builder above already drew them.
      case "context.working":
        this.working.start();
        this.startTicker();
        break;
      case "session.switched":
        this.banner.update({ session: shortId(event.to) });
        this.refreshStatus();
        this.setTitle();
        break;
      case "budget.warning":
        this.transcript.addChild(new NoticeView(this.theme, "warning", `${Math.round(event.share * 100)}% of the session budget is used (${event.detail}).`));
        break;
      default:
        break;
    }
    this.tui.requestRender();
  }

  /** Waiting messages as typed, without attached files. */
  private queuedTexts(): string[] {
    return this.session.queued.map((q) => splitAttachments(q).text);
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      this.working.tick();
      this.builder.tick(this.transcriptView());
      this.workflowPanel.tick();
      this.tui.requestRender();
    }, 80);
  }

  /** The terminal width, and how many transcript lines fit on screen above the live area. */
  private transcriptView(): { width: number; rows: number } {
    const { columns: width, rows } = this.tui.terminal;
    const below = [this.working, this.todos, this.workflowPanel, this.inputSlot, this.status].reduce((n, c) => n + c.render(width).length, 0);
    return { width, rows: Math.max(0, rows - below) };
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
  }

  /**
   * How the current model is named: "Claude Sonnet 5.5" for a provider model; for an agent,
   * the agent and the model it says it uses ("Claude Agent", "Opus 5.5"), or the one asked for.
   */
  private modelNames(): { name: string; detail?: string; source: string } {
    const model = this.session.model;
    if (model.provider !== "agent") return { name: model.name || modelLabel(modelRef(model)), source: model.provider };
    const { agentId, model: asked } = agentParts(model);
    const spec = this.opts.agents?.().find((a) => a.id === agentId);
    const reported = this.agentReported?.agent === agentId ? this.agentReported.model : undefined;
    const detail = reported ? prettyModel(reported) : asked ? prettyModel(asked) : "its default model";
    return { name: spec?.name ?? model.name.split(" · ")[0] ?? agentId, detail, source: "agent" };
  }

  private modelText(): string {
    const { name, detail } = this.modelNames();
    return detail ? `${name} · ${detail}` : name;
  }

  private refreshStatus(): void {
    const stats = this.session.stats();
    const names = this.modelNames();
    this.status.update({
      model: modelRef(this.session.model),
      modelName: names.name,
      ...(names.detail ? { modelDetail: names.detail } : {}),
      source: names.source,
      ...(this.session.effort ? { effort: this.session.effort } : {}),
      ...(this.session.mode ? { mode: this.session.mode } : {}),
      contextTokens: stats.contextTokens,
      contextWindow: this.session.model.contextWindow,
      cacheHitRate: stats.cacheHitRate,
      cost: stats.total.cost,
      session: shortId(this.session.id),
    });
  }

  private updateTodos(): void {
    this.todos.update(this.session.todos ?? [], this.session.busy);
  }

  private setTitle(): void {
    const title = this.opts.log.getSession(this.session.id)?.title;
    this.tui.terminal.setTitle(title ? `fry · ${title}` : "fry");
  }

  private notice(level: NoticeLevel, text: string): void {
    this.transcript.addChild(new NoticeView(this.theme, level, text));
    this.tui.requestRender();
  }

  // ── approvals ──────────────────────────────────────────────────

  private decide(callId: string, answer: ApprovalAnswer): void {
    if (this.isWorkflowApproval(callId)) this.workflow!.run.respond(callId, answer);
    else this.session.respond(callId, answer);
    this.removeApproval(callId);
  }

  private isWorkflowApproval(callId: string): boolean {
    return this.workflow?.run.pendingApprovals().some((r) => r.callId === callId) ?? false;
  }

  // ── workflows ──────────────────────────────────────────────────

  private async workflowCommand(arg: string): Promise<void> {
    const launcher = this.opts.workflows;
    if (!launcher) return this.notice("warning", "Workflows are not available here.");
    if (!arg) {
      const rows = launcher.list().map((w) => `${this.theme.fg("accent", w.name.padEnd(22))} ${this.theme.fg("muted", w.description ?? "")}${w.kind === "builtin" ? this.theme.fg("faint", " (built-in)") : ""}`);
      return this.notice("info", ["Run one with /workflow <name> key=value …, or /workflow resume <run-id>.", ...rows].join("\n"));
    }
    if (this.workflow) return this.notice("warning", `Workflow ${this.workflow.name} is still running. Press esc to stop it first.`);
    const words = splitWords(arg);
    const resume = words[0] === "resume";
    const target = resume ? words[1] : words[0];
    if (!target) return this.notice("warning", "Usage: /workflow resume <run-id>");
    const inputs: Record<string, unknown> = {};
    for (const word of words.slice(resume ? 2 : 1)) {
      const eq = word.indexOf("=");
      if (eq <= 0) return this.notice("warning", `Inputs are key=value; "${word}" is not.`);
      inputs[word.slice(0, eq)] = word.slice(eq + 1);
    }
    let started: { run: WorkflowRun; name: string };
    try {
      started = await launcher.start(target, inputs, { resume, session: this.session });
    } catch (error) {
      return this.notice("warning", error instanceof Error ? error.message : String(error));
    }
    this.attachRun(started);
  }

  /** /delegate and /goal: built-in workflows started through the CLI's launcher. */
  private async delegateCommand(kind: "delegate" | "goal", arg: string): Promise<void> {
    const launcher = this.opts.delegate;
    if (!launcher) return this.notice("warning", "Manager mode is not available here.");
    if (kind === "delegate" && !arg) {
      const board = launcher.lastBoard();
      if (!board) return this.notice("info", "No delegated work yet. Try /delegate <goal> --agents opencode,claude --check \"pnpm test\".");
      return this.notice("info", ["Last /delegate run:", ...board].join("\n"));
    }
    if (this.workflow) return this.notice("warning", `Workflow ${this.workflow.name} is still running. Press esc to stop it first.`);
    try {
      const started = kind === "delegate" ? await launcher.delegate(arg, this.session) : await launcher.goal(arg, this.session);
      if ("message" in started) return this.notice("success", started.message);
      this.attachRun(started);
    } catch (error) {
      this.notice("warning", error instanceof Error ? error.message : String(error));
    }
  }

  private attachRun(started: { run: WorkflowRun; name: string }): void {
    const { run, name } = started;
    this.workflowPanel.start(name);
    if (!this.working.running) this.working.start();
    this.startTicker();
    const off = run.subscribe((event) => this.onWorkflowEvent(event));
    this.workflow = { run, name, off };
    this.tui.requestRender();
  }

  private onWorkflowEvent(event: WorkflowEvent): void {
    switch (event.type) {
      case "permission.requested":
        if (!this.approvals.some((r) => r.callId === event.request.callId)) this.approvals.push(event.request);
        this.syncInput();
        break;
      case "permission.resolved":
        this.removeApproval(event.callId);
        break;
      case "warning":
        this.notice("warning", event.text);
        break;
      case "run.finished": {
        const wf = this.workflow;
        if (!wf) break;
        wf.off();
        this.workflow = undefined;
        this.workflowPanel.finish(event.result);
        const r = event.result;
        const output = typeof r.output === "string" ? r.output : r.output === undefined ? "" : JSON.stringify(r.output, null, 2);
        this.session.recordWorkflowResult({ runId: r.runId, name: wf.name, status: r.status, output, ...(r.error ? { error: r.error } : {}), cost: r.cost });
        const pending = new Set(wf.run.pendingApprovals().map((p) => p.callId));
        this.approvals = this.approvals.filter((a) => !pending.has(a.callId));
        this.syncInput();
        if (!this.session.busy) {
          this.working.stop();
          this.stopTicker();
        }
        break;
      }
      default:
        this.workflowPanel.apply(event);
    }
    this.tui.requestRender();
  }

  private removeApproval(callId: string): void {
    this.builder.awaitingApproval(callId, false);
    const before = this.approvals.length;
    this.approvals = this.approvals.filter((r) => r.callId !== callId);
    if (this.approvals.length !== before) this.syncInput();
  }

  /** Show the first waiting approval in place of the editor, or the editor when none wait. */
  private syncInput(): void {
    const next = this.approvals[0];
    if (next) this.approval.show(next, { index: 1, total: this.approvals.length });
    else this.approval.clear();
    // An approval comes first; a picker waits under it and comes back after.
    const target: Component = next ? this.approval : (this.panel ?? this.editor);
    if (this.inputSlot.children[0] !== target) {
      this.inputSlot.clear();
      this.inputSlot.addChild(target);
      this.tui.setFocus(target);
    }
    this.tui.requestRender();
  }

  private focusInput(): void {
    this.tui.setFocus(this.inputSlot.children[0] ?? this.editor);
  }

  // ── input ──────────────────────────────────────────────────────

  private async shell(command: string): Promise<void> {
    const cmd = command.trim();
    if (!cmd) return this.notice("info", "Type a command after !, for example !git status");
    const own = !this.working.running;
    if (own) {
      this.working.start("Running");
      this.startTicker();
      this.tui.requestRender();
    }
    try {
      await this.session.runShell(cmd);
    } catch (error) {
      this.notice("error", `The command could not run: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (own && !this.session.busy) {
        this.working.stop();
        this.stopTicker();
      }
      this.tui.requestRender();
    }
  }

  /** Append the files named by "@path" mentions. The transcript still shows the message as typed. */
  private withAttachments(text: string): { text: string; read: string[] } {
    const blocks: string[] = [];
    const read: string[] = [];
    const seen = new Set<string>();
    for (const m of text.matchAll(/(?:^|\s)@(?:"([^"]+)"|(\S+))/g)) {
      const token = m[1] ?? m[2] ?? "";
      const candidates = m[1] ? [token] : [token, token.replace(/[.,;:!?)\]}'"]+$/, "")];
      for (const candidate of candidates) {
        if (!candidate) continue;
        const file = readAttachment(this.opts.cwd, candidate);
        if (!file) continue;
        if (!seen.has(file.path)) {
          seen.add(file.path);
          blocks.push(file.block);
          // A file attached whole counts as read, so the model can edit it straight away.
          if (file.complete) read.push(file.abs);
        }
        break;
      }
    }
    return { text: blocks.length > 0 ? `${text}\n\n${blocks.join("\n\n")}` : text, read };
  }

  private cycleMode(): void {
    const modes = PERMISSION_MODES;
    const next = modes[(modes.indexOf(this.session.mode) + 1) % modes.length];
    if (next) this.session.setMode(next);
  }

  private handleKey(data: string): { consume: boolean } | undefined {
    if (this.panel && this.approvals.length === 0) {
      // ctrl+c closes a picker like esc does; a second and third press then quit as usual.
      if (matchesKey(data, Key.ctrl("c"))) {
        this.closePanel();
        return { consume: true };
      }
      return undefined;
    }
    if (matchesKey(data, Key.shift("tab"))) {
      this.cycleMode();
      return { consume: true };
    }
    if (matchesKey(data, Key.escape)) {
      // With an approval on screen, esc belongs to the panel: it denies, or leaves the feedback input.
      if (this.approvals.length > 0) return undefined;
      if (this.session.busy || this.session.shellRunning) {
        this.session.abort();
        return { consume: true };
      }
      if (this.workflow) {
        this.workflow.run.abort();
        return { consume: true };
      }
      return undefined;
    }
    if (matchesKey(data, Key.ctrl("c"))) {
      if (this.session.busy) {
        this.session.abort();
      } else if (this.editor.getText().length > 0) {
        this.editor.setText("");
      } else if (Date.now() - this.lastCtrlC < 1500) {
        this.stop();
      } else {
        this.lastCtrlC = Date.now();
        this.notice("info", "Press ctrl+c again to quit.");
      }
      return { consume: true };
    }
    if (matchesKey(data, Key.ctrl("d")) && this.inputSlot.children[0] === this.editor && this.editor.getText().length === 0) {
      this.stop();
      return { consume: true };
    }
    return undefined;
  }

  // ── commands ───────────────────────────────────────────────────

  private async command(line: string): Promise<void> {
    const [name = "", ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (name) {
      case "help":
        return this.notice("info", helpText(this.theme, this.opts.commands, this.opts.skills));
      case "exit":
      case "quit":
        return this.stop();
      case "new":
      case "clear":
        if (this.session.busy) return this.notice("warning", "Wait for the current reply, or press esc first.");
        this.session.close();
        this.attach(this.opts.newSession(this.session.model));
        return this.notice("success", "New session started.");
      case "thinking":
        this.showThinking = !this.showThinking;
        for (const child of this.transcript.children) child.invalidate();
        return this.notice("info", this.showThinking ? "Showing thinking." : "Hiding thinking.");
      case "usage":
        return this.notice("info", this.usageText());
      case "effort":
        return this.setEffort(arg);
      case "model":
        return arg ? this.selectModel(arg) : this.pickModel();
      case "sessions":
        return this.pickSession();
      case "mode":
        return this.setMode(arg);
      case "todos":
        return this.showTodos();
      case "init":
        void this.session.prompt(INIT_PROMPT);
        return;
      case "workflow":
      case "workflows":
        return this.workflowCommand(arg);
      case "extensions":
        return this.notice("info", this.opts.extensionsReport?.() ?? "No extensions loaded.");
      case "delegate":
      case "goal":
        return this.delegateCommand(name, arg);
      case "agents":
        return this.agentsHub();
      case "memory":
        return void this.memoryCommand(arg);
      case "remember": {
        if (!this.opts.memory) return this.notice("info", "Memory is not available in this session.");
        if (!arg.trim()) return this.notice("info", "Usage: /remember <something to keep>. New sessions see it; this one already has its snapshot.");
        try {
          return this.notice("success", `${this.opts.memory.add("memory", arg)}. New sessions will see it.`);
        } catch (error) {
          return this.notice("warning", error instanceof Error ? error.message : String(error));
        }
      }
      case "gateway":
        return this.gatewayHub();
      default: {
        if (CONTEXT_COMMANDS.some((c) => c.name === name)) {
          const out = await runContextCommand(this.session, name, arg, this.theme);
          if (out) this.notice(out.level, out.text);
          return;
        }
        const custom = this.opts.commands?.find((c) => c.name === name);
        if (custom) return this.sendExpanded(line.trim(), name, expandCommand(custom, arg));
        const skill = this.opts.skills?.find((s) => s.name === name);
        if (skill) return this.sendExpanded(line.trim(), name, skillCommandText(skill, arg));
        return this.notice("warning", `Unknown command /${name}. Type /help for the list.`);
      }
    }
  }

  private setEffort(arg: string): void {
    if (!arg) return this.notice("info", `Effort is ${this.session.effort ?? "the model default"}. Options: ${EFFORTS.join(", ")}.`);
    if (!EFFORTS.includes(arg as Effort)) return this.notice("warning", `Effort must be one of: ${EFFORTS.join(", ")}.`);
    this.session.setEffort(arg as Effort);
    this.refreshStatus();
    this.notice("success", `Effort set to ${arg}.`);
  }

  private async selectModel(ref: string): Promise<void> {
    const model = this.opts.provider.resolveModel(ref);
    if (!model) return this.notice("warning", `No model called "${ref}". Try /model to pick from a list.`);
    if (!(await this.opts.provider.isConfigured(model))) {
      if (model.provider === "agent") return this.notice("warning", `The ${model.name} agent is not installed. Pick it in /model to see how to install it.`);
      return this.notice("warning", `${modelRef(model)} needs an API key. Pick ${model.provider} in /model to add one, or run \`fry auth set ${model.provider}\`.`);
    }
    if (modelRef(model) === modelRef(this.session.model)) return this.notice("info", `Already using ${modelRef(model)}.`);
    // A long conversation is compacted first, so the new model starts from a summary. The
    // model.changed event draws its own line in the transcript.
    if (this.session.busy) {
      this.session.setModel(model);
      return;
    }
    this.working.start();
    this.startTicker();
    try {
      await this.session.switchModel(model);
    } finally {
      this.working.stop();
      this.stopTicker();
      this.tui.requestRender();
    }
  }

  private setMode(arg: string): void {
    const mode = this.session.mode;
    if (!arg) {
      const rows = PERMISSION_MODES.map(
        (m) => `${modeBadge(this.theme, m)}${" ".repeat(Math.max(1, 11 - m.length))}${this.theme.fg("muted", MODE_DESCRIPTIONS[m])}${m === mode ? this.theme.fg("faint", "  (current)") : ""}`,
      );
      return this.notice("info", [`Mode is ${mode}. Shift+Tab cycles modes, or /mode <name>.`, ...rows].join("\n"));
    }
    if (!PERMISSION_MODES.includes(arg as PermissionMode)) return this.notice("warning", `Mode must be one of: ${PERMISSION_MODES.join(", ")}.`);
    if (arg === mode) return this.notice("info", `Already in ${mode} mode.`);
    // The mode.changed event draws its own line in the transcript.
    this.session.setMode(arg as PermissionMode);
  }

  private showTodos(): void {
    const todos = this.session.todos ?? [];
    if (todos.length === 0) return this.notice("info", "No tasks yet. Fry keeps a task list for work with several steps.");
    const done = todos.filter((t) => t.status === "completed").length;
    this.notice("info", [`Tasks · ${done} of ${todos.length} done`, ...todos.map((t) => todoLine(this.theme, t))].join("\n"));
  }

  /**
   * /model: providers and agents first, every one Fry knows, set up or not. A provider opens
   * its models; one without a key asks for it; an agent is chosen directly, or shows how to
   * install it.
   */
  private async pickModel(): Promise<void> {
    const provider = this.opts.provider;
    const all = provider.listModels();
    const byProvider = new Map<string, ModelInfo[]>();
    for (const m of all) {
      if (m.provider === "agent") continue;
      byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    }
    const configured = new Set<string>();
    await Promise.all(
      [...byProvider].map(async ([p, models]) => {
        if (await provider.isConfigured(models[0]!)) configured.add(p);
      }),
    );
    const current = this.session.model;
    const count = (n: number) => `${n} model${n === 1 ? "" : "s"}`;
    const ready: SelectItem[] = [];
    const missing: SelectItem[] = [];
    for (const [p, models] of [...byProvider].sort(([a], [b]) => a.localeCompare(b))) {
      const here = current.provider === p ? " · current" : "";
      const recipe = providerRecipe(p);
      if (configured.has(p)) ready.push({ value: `provider:${p}`, label: p, description: `${count(models.length)} · ready${here}` });
      else if (recipe?.agent) missing.push({ value: `setup:${p}`, label: p, description: `${count(models.length)} · signs in through agent/${recipe.agent} · enter to set up` });
      else if (recipe && !recipe.keyWorks) missing.push({ value: `setup:${p}`, label: p, description: `${count(models.length)} · needs a cloud login · enter to set up` });
      else missing.push({ value: `key:${p}`, label: p, description: `${count(models.length)} · needs an API key${this.opts.saveKey ? " · enter to add one" : ""}` });
    }
    const agents = this.opts.agents?.() ?? all.filter((m) => m.provider === "agent").map((m) => ({ id: m.id, name: m.name, status: "ready" }) as AgentSpec);
    const agentReady: SelectItem[] = [];
    const agentMissing: SelectItem[] = [];
    for (const a of agents) {
      if (a.status === "unavailable") continue;
      const ref = `agent/${a.id}`;
      const here = current.provider === "agent" && agentParts(current).agentId === a.id ? " · current" : "";
      if (a.status === "ready") agentReady.push({ value: ref, label: ref, description: `agent · ${a.name}${a.description ? ` — ${a.description}` : ""}${here}` });
      else agentMissing.push({ value: `install:${a.id}`, label: ref, description: `agent · not installed · ${agentRecipe(a.id)?.packages ? "enter to install" : "enter for how to install"}` });
    }
    const items = [...ready, ...agentReady, ...missing, ...agentMissing];
    if (items.length === 0) return this.notice("warning", "No models or agents found.");
    const selected = current.provider === "agent" ? `agent/${agentParts(current).agentId}` : `provider:${current.provider}`;
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    this.showPicker(
      items,
      `Models · ${plural(ready.length, "provider")} ready · ${plural(agentReady.length, "agent")} · ${missing.length} more need a key`,
      (value) => {
        if (value.startsWith("provider:")) return this.pickProviderModel(value.slice(9), byProvider.get(value.slice(9)) ?? []);
        if (value.startsWith("key:")) return this.askForKey(value.slice(4), byProvider.get(value.slice(4)) ?? []);
        if (value.startsWith("setup:")) return void this.setupProvider(value.slice(6), byProvider.get(value.slice(6)) ?? []);
        if (value.startsWith("install:")) {
          const agent = agents.find((a) => a.id === value.slice(8));
          if (agent) return void this.setupAgent(agent);
          return;
        }
        if (value.startsWith("agent/")) {
          const agent = agents.find((a) => `agent/${a.id}` === value);
          if (agent && this.opts.agentModels) return void this.pickAgentModel(agent);
        }
        void this.selectModel(value);
      },
      { selected },
    );
  }

  /** The second level for an agent: its default, or one of its own models. */
  private async pickAgentModel(agent: AgentSpec): Promise<void> {
    let models: { id: string; name?: string; description?: string }[] = [];
    if (agent.protocol !== "claude-code") this.notice("info", `Asking ${agent.name} which models it offers…`);
    try {
      models = (await this.opts.agentModels?.(agent.id)) ?? [];
    } catch (error) {
      this.notice("warning", `${agent.name} did not list its models (${error instanceof Error ? error.message.split("\n")[0] : String(error)}). Using its default.`);
    }
    const current = this.session.model.provider === "agent" ? modelRef(this.session.model) : undefined;
    const base = `agent/${agent.id}`;
    const items: SelectItem[] = [
      { value: base, label: "default", description: `whatever ${agent.name} is set to use${current === base ? " · current" : ""}` },
      ...models.map((m) => ({
        value: `${base}/${m.id}`,
        label: m.id,
        description: `${m.name && m.name !== m.id ? m.name : prettyModel(m.id)}${m.description ? ` — ${m.description}` : ""}${current === `${base}/${m.id}` ? " · current" : ""}`,
      })),
    ];
    this.showPicker(items, `${agent.name} · pick its model${models.length === 0 ? " (it lists none)" : ` · ${models.length} models`}`, (value) => void this.selectModel(value), {
      ...(current ? { selected: current } : {}),
      hint: "↑↓ move · enter choose · esc back to providers",
      onBack: () => void this.pickModel(),
    });
  }

  // ── setting agents and providers up ──────────────────────────────

  /** /agents: every agent, what state it is in, and enter for what can be done about it. */
  private agentsHub(): void {
    const agents = (this.opts.agents?.() ?? []).filter((a) => a.status !== "unavailable");
    if (agents.length === 0) return this.notice("info", this.opts.agentsReport?.() ?? "No agent backends are known.");
    const current = this.session.model.provider === "agent" ? agentParts(this.session.model).agentId : undefined;
    const items: SelectItem[] = agents.map((a) => {
      const recipe = agentRecipe(a.id);
      const state =
        a.status === "ready"
          ? `ready${a.id === current ? " · current" : ""}${recipe?.setup ? " · enter to use or sign in" : " · enter to use"}`
          : recipe?.packages
            ? "not installed · enter to install"
            : "not installed · enter for how to install";
      return { value: a.id, label: a.name, description: `agent/${a.id} · ${state}` };
    });
    const ready = agents.filter((a) => a.status === "ready").length;
    this.showPicker(items, `Agents · ${ready} ready · ${agents.length - ready} not installed`, (id) => {
      const agent = agents.find((a) => a.id === id);
      if (agent) void this.setupAgent(agent, () => this.agentsHub());
    });
  }

  /** What can be done with one agent: install it, sign in, or use it as the model. */
  private async setupAgent(agent: AgentSpec, back: () => void = () => void this.pickModel()): Promise<void> {
    const recipe = agentRecipe(agent.id);
    const fresh = this.findAgent(agent.id) ?? agent;
    const items: SelectItem[] = [];
    if (fresh.status === "ready") {
      items.push({ value: "use", label: "Use it", description: `make agent/${fresh.id} the model${this.opts.agentModels ? ", then pick its model" : ""}` });
      if (recipe?.setup) items.push({ value: "setup", label: recipe.setup.short, description: `${recipe.setup.label} · runs: ${shellText(recipe.setup.command)}` });
      if (recipe?.packages) items.push({ value: "install", label: "Update it", description: `runs: ${shellText(this.plan(recipe.packages).command)}` });
    } else if (recipe?.packages) {
      const plan = this.plan(recipe.packages);
      if (recipe.setup) items.push({ value: "install+setup", label: `Install, then ${recipe.setup.short.toLowerCase()}`, description: `${recipe.setup.label} · runs: ${shellText(plan.command)}, then ${shellText(recipe.setup.command)}` });
      items.push({ value: "install", label: "Install only", description: `runs: ${shellText(plan.command)}` });
    } else {
      const how = recipe?.installUrl ?? fresh.installHint;
      return this.notice("info", [`${fresh.name} has no package Fry can install.`, ...(how ? [`How to install it: ${how}`] : []), "Once its command is on your PATH, open /agents again: it shows as ready without restarting Fry."].join("\n"));
    }
    this.showPicker(items, `${fresh.name} · ${fresh.status === "ready" ? "ready" : "not installed"}`, (choice) => void this.runAgentSetup(fresh, choice, back), {
      hint: "↑↓ move · enter run · esc back",
      onBack: back,
    });
  }

  private async runAgentSetup(agent: AgentSpec, choice: string, back: () => void): Promise<void> {
    const recipe = agentRecipe(agent.id);
    if (choice === "use") {
      if (this.opts.agentModels) return void this.pickAgentModel(agent);
      return void this.selectModel(`agent/${agent.id}`);
    }
    if ((choice === "install" || choice === "install+setup") && recipe?.packages) {
      const plan = this.plan(recipe.packages);
      const code = await this.handOver(plan.command, [`Installing ${agent.name}.`, ...plan.notes]);
      this.opts.refreshAgents?.();
      const now = this.findAgent(agent.id);
      if (code !== 0 || now?.status !== "ready") {
        return this.notice("warning", code === 0 ? `${agent.name} installed, but its command is not on your PATH yet. ${plan.notes.at(-1) ?? ""}`.trim() : `The install did not finish (exit code ${code ?? "unknown"}). Nothing in Fry changed.`);
      }
      this.notice("success", `${agent.name} is installed.`);
      if (choice === "install+setup" && recipe.setup) return this.runAgentSetup(now, "setup", back);
      return void this.setupAgent(now, back);
    }
    if (choice === "setup" && recipe?.setup) {
      const code = await this.handOver(recipe.setup.command, [`${recipe.setup.label}.`, ...(recipe.setup.note ? [recipe.setup.note] : []), `This is ${agent.name}'s own sign-in: what you type goes to it, not to Fry.`]);
      this.notice(code === 0 ? "success" : "warning", code === 0 ? `${agent.name} is set up. Choose "Use it" to make it the model.` : `${agent.name}'s setup ended with exit code ${code ?? "unknown"}.`);
      const now = this.findAgent(agent.id) ?? agent;
      return void this.setupAgent(now, back);
    }
  }

  /** Providers that need a login or more than a key: say what, and offer the login. */
  private async setupProvider(providerId: string, models: ModelInfo[]): Promise<void> {
    const recipe = providerRecipe(providerId);
    if (!recipe) return this.askForKey(providerId, models);
    if (recipe.agent) {
      const agent = this.findAgent(recipe.agent);
      this.notice("info", recipe.note);
      if (agent) return void this.setupAgent(agent);
      return;
    }
    const items: SelectItem[] = [];
    if (recipe.login) items.push({ value: "login", label: recipe.login.label, description: `runs: ${shellText(recipe.login.command)}` });
    if (recipe.keyWorks && this.opts.saveKey) items.push({ value: "key", label: "Enter an API key", description: "saved to Fry's key file" });
    items.push({ value: "check", label: "Check again", description: "after setting it up outside Fry" });
    this.notice("info", recipe.note);
    this.showPicker(items, `${providerId} · needs setup`, async (choice) => {
      if (choice === "key") return this.askForKey(providerId, models);
      if (choice === "login" && recipe.login) {
        const code = await this.handOver(recipe.login.command, [recipe.login.label, recipe.note]);
        if (code === undefined) return this.notice("warning", `${recipe.login.command[0]} is not installed, so Fry cannot run it.`);
      }
      const ok = models[0] ? await this.opts.provider.isConfigured(models[0]) : false;
      if (ok) return this.pickProviderModel(providerId, models);
      this.notice("warning", `${providerId} is not set up yet. ${recipe.note}`);
    }, { hint: "↑↓ move · enter run · esc back", onBack: () => void this.pickModel() });
  }

  // ── memory and gateway (Phase 5) ────────────────────────────────

  private async memoryCommand(arg: string): Promise<void> {
    const memory = this.opts.memory;
    if (!memory) return this.notice("info", "Memory is not available in this session.");
    const [sub, which = "memory"] = arg.split(/\s+/).filter(Boolean);
    if (sub === "edit") {
      if (!["user", "memory", "project", "soul"].includes(which)) return this.notice("warning", "Use /memory edit user, memory, project or soul.");
      const path = memory.pathOf(which as "user" | "memory" | "project" | "soul");
      const { mkdirSync } = await import("node:fs");
      const { dirname } = await import("node:path");
      mkdirSync(dirname(path), { recursive: true });
      const editor = (process.env.VISUAL || process.env.EDITOR || "vi").split(/\s+/);
      const code = await this.handOver([...editor, path], [`Editing ${path}.`, "Fry sees the change from the next session on."], false);
      if (code === undefined) return;
      return this.notice(code === 0 ? "success" : "warning", code === 0 ? `Saved ${path}. New sessions will see it.` : `The editor ended with exit code ${code}.`);
    }
    const lines: string[] = [];
    for (const f of memory.list()) {
      if (!f.exists) continue;
      const name = f.target === "user" ? "About you (USER.md)" : f.target === "memory" ? "Notes (MEMORY.md)" : f.target === "project" ? "This project" : f.target === "soul" ? "Personality (SOUL.md)" : `Fact: ${f.path.split("/").pop()}`;
      lines.push(`${name} · ${f.chars}${f.cap ? `/${f.cap}` : ""} chars`);
      if (f.target !== "soul" && f.target !== "fact") for (const e of f.entries.slice(0, 20)) lines.push(`  • ${e}`);
    }
    if (lines.length === 0) lines.push("Nothing saved yet. Tell Fry to remember something, or write USER.md yourself with /memory edit user.");
    lines.push("", "/memory edit user|memory|project|soul opens a file. Changes apply from the next session.");
    this.notice("info", lines.join("\n"));
  }

  private gatewayHub(): void {
    const gw = this.opts.gateway;
    if (!gw) return this.notice("info", "The gateway is not available here.");
    const status = gw.status();
    const items: SelectItem[] = [];
    for (const p of gw.pending()) items.push({ value: `pair:${p.code}`, label: `Approve ${p.name}`, description: `${p.platform} · code ${p.code} · ${p.minutesLeft} min left · enter approves` });
    items.push({ value: "connect", label: gw.hasToken() ? "Change the Telegram bot" : "Connect Telegram", description: gw.hasToken() ? "replace the saved bot token" : "paste the token @BotFather gives you" });
    const allowed = gw.allowed();
    if (allowed.length > 0) items.push({ value: "people", label: "People who can use Fry", description: allowed.map((u) => `${u.name}${u.owner ? " (owner)" : ""}`).join(", ") });
    items.push({ value: "how", label: "How it works", description: status.running ? "the gateway is running" : "start it with fry gateway in a terminal" });
    this.showPicker(items, `Gateway · ${status.detail}`, (value) => {
      if (value.startsWith("pair:")) {
        try {
          this.notice("success", gw.approve(value.slice(5)));
        } catch (error) {
          this.notice("error", error instanceof Error ? error.message : String(error));
        }
        return;
      }
      if (value === "connect") return this.connectTelegram(gw);
      if (value === "people") return this.notice("info", allowed.map((u) => `${u.name} · ${u.platform}${u.owner ? " · owner" : ""}`).join("\n") + "\nRemove someone with fry gateway revoke <name>.");
      this.notice(
        "info",
        [
          "Chat with Fry from your phone:",
          "1. Connect Telegram here (a bot token from @BotFather).",
          "2. Run fry gateway in a terminal (or as a service: fry gateway --print-service).",
          "3. Message your bot. It replies with a pairing code; approve it here or with fry gateway pair <code>.",
          "Approvals come to the chat as buttons. Scheduled jobs (fry cron, or ask Fry to schedule something) deliver there too.",
        ].join("\n"),
      );
    });
  }

  private connectTelegram(gw: GatewayControl): void {
    const prompt = new SecretPrompt(
      this.theme,
      "Telegram bot token",
      "In Telegram, message @BotFather, send /newbot and copy the token it gives you (123456789:AA…). It stays hidden, is checked with Telegram, and saved in Fry's key file. enter saves · esc goes back.",
    );
    prompt.onCancel = () => this.gatewayHub();
    prompt.onSubmit = (token) => {
      this.closePanel();
      if (!token.trim()) return this.gatewayHub();
      this.notice("info", "Checking the token with Telegram…");
      gw.connect(token.trim()).then(
        (bot) => this.notice("success", `Connected to @${bot}. Next: run fry gateway in a terminal, message @${bot}, and approve the code it sends you with /gateway.`),
        (error) => this.notice("error", `Telegram did not accept that token: ${error instanceof Error ? error.message : String(error)}. Nothing was saved.`),
      );
    };
    this.showPanel(prompt);
  }

  private findAgent(id: string): AgentSpec | undefined {
    return this.opts.agents?.().find((a) => a.id === id);
  }

  private plan(packages: string[]): InstallPlan {
    return (this.opts.installPlan ?? installPlan)(packages);
  }

  /**
   * Give the terminal to a setup command: Fry's screen steps aside, the command talks to the
   * user directly, and Fry comes back when it ends (after Enter, so its output can be read).
   * Resolves with the exit code, or undefined when the command could not start.
   */
  private async handOver(command: string[], intro: string[], pause = true): Promise<number | undefined> {
    if (this.session.busy) {
      this.notice("warning", "Wait for the current reply, or press esc first.");
      return undefined;
    }
    if (this.opts.runCommand) return this.opts.runCommand(command, this.opts.cwd);
    this.stopTicker();
    this.tui.stop({ preserveScreen: true });
    const out = process.stdout;
    out.write(`\n\x1b[1;38;5;209mfry\x1b[0m · ${intro[0] ?? ""}\n`);
    for (const line of intro.slice(1)) out.write(`    ${line}\n`);
    out.write(`\x1b[2m$ ${shellText(command)}\x1b[0m\n\n`);
    const code = await new Promise<number | undefined>((resolve) => {
      const child = spawn(command[0]!, command.slice(1), { cwd: this.opts.cwd, stdio: "inherit" });
      child.once("error", (error: NodeJS.ErrnoException) => {
        out.write(`\n${error.code === "ENOENT" ? `${command[0]} was not found on your PATH.` : error.message}\n`);
        resolve(undefined);
      });
      child.once("exit", (status) => resolve(status ?? 1));
    });
    if (pause || code !== 0) {
      out.write(`\n\x1b[2m${code === 0 ? "Done." : `Ended with exit code ${code ?? "unknown"}.`} Press Enter to return to Fry.\x1b[0m`);
      await new Promise<void>((resolve) => {
        const rl = createInterface({ input: process.stdin });
        rl.once("line", () => {
          rl.close();
          resolve();
        });
      });
    }
    this.tui.start();
    this.tui.requestRender(true);
    return code;
  }

  private pickProviderModel(providerId: string, models: ModelInfo[]): void {
    const items: SelectItem[] = models.map((m) => ({
      value: modelRef(m),
      label: m.id,
      description: `${m.name !== m.id ? `${m.name} · ` : ""}${formatTokens(m.contextWindow)} ctx${m.cost && m.cost.input > 0 ? ` · $${m.cost.input}/$${m.cost.output} per M` : ""}${modelRef(m) === modelRef(this.session.model) ? " · current" : ""}`,
    }));
    this.showPicker(items, `${providerId} · ${models.length} model${models.length === 1 ? "" : "s"}`, (value) => void this.selectModel(value), {
      selected: modelRef(this.session.model),
      hint: "↑↓ move · enter choose · esc back to providers",
      onBack: () => void this.pickModel(),
    });
  }

  /** Ask for a provider's API key, hidden, save it, then list its models. */
  private askForKey(providerId: string, models: ModelInfo[]): void {
    const save = this.opts.saveKey;
    if (!save) return this.notice("info", `${providerId} needs an API key. Run "fry auth set ${providerId}" in a terminal.`);
    const prompt = new SecretPrompt(
      this.theme,
      `API key for ${providerId}`,
      `The key stays hidden and is saved in Fry's key file, readable only by you. enter saves · esc goes back.\nOr run "fry auth set ${providerId}", or set the provider's usual environment variable.`,
    );
    prompt.onCancel = () => void this.pickModel();
    prompt.onSubmit = (key) => {
      if (!key) return void this.pickModel();
      if (/\s/.test(key)) {
        this.closePanel();
        return this.notice("warning", "That key contains spaces, so it was not saved.");
      }
      let where: string;
      try {
        where = save(providerId, key);
      } catch (error) {
        this.closePanel();
        return this.notice("error", error instanceof Error ? error.message : String(error));
      }
      this.notice("success", `Saved the ${providerId} key (…${key.slice(-4)}) to ${where}.`);
      this.pickProviderModel(providerId, models);
    };
    this.showPanel(prompt);
  }

  private pickSession(): void {
    const sessions = this.opts.log.listSessions({ cwd: this.opts.cwd, limit: 30 }).filter((s) => s.eventCount > 2);
    if (sessions.length === 0) return this.notice("info", "No earlier sessions in this directory.");
    const items: SelectItem[] = sessions.map((s) => ({
      value: s.id,
      label: s.title ?? "(untitled)",
      description: `${relativeTime(s.updatedAt)} · ${modelLabel(s.model)} · ${shortId(s.id)}`,
    }));
    this.showPicker(items, "Open a session", (id) => {
      if (id === this.session.id) return;
      if (this.session.busy) return this.notice("warning", "Wait for the current reply, or press esc first.");
      this.session.close();
      this.attach(this.opts.openSession(id, this.session.model));
      this.notice("success", "Session resumed.");
    });
  }

  private showPicker(items: SelectItem[], title: string, onSelect: (value: string) => void, opts: { selected?: string; hint?: string; onBack?: () => void } = {}): void {
    const rows = this.tui.terminal.rows || 24;
    const picker = new Picker(this.theme, items, {
      title,
      maxVisible: Math.min(14, Math.max(3, rows - 12)),
      ...(opts.selected ? { selected: opts.selected } : {}),
      ...(opts.hint ? { hint: opts.hint } : {}),
    });
    picker.onSelect = (item) => {
      this.closePanel();
      onSelect(item.value);
    };
    picker.onCancel = () => {
      this.closePanel();
      opts.onBack?.();
    };
    this.showPanel(picker);
  }

  /** Open a picker or prompt in place of the input box. */
  private showPanel(panel: Component): void {
    this.panel = panel;
    this.syncInput();
  }

  private closePanel(): void {
    this.panel = undefined;
    this.syncInput();
  }

  private usageText(): string {
    const s = this.session.stats();
    const prompt = s.total.input + s.total.cacheRead + s.total.cacheWrite;
    return [
      `Session ${shortId(this.session.id)} · ${s.turns} turn${s.turns === 1 ? "" : "s"} · ${modelRef(this.session.model)}`,
      `Prompt tokens: ${formatTokens(prompt)} (${formatTokens(s.total.cacheRead)} cache reads, ${formatTokens(s.total.cacheWrite)} cache writes, ${formatTokens(s.total.input)} uncached)`,
      `Output tokens: ${formatTokens(s.total.output)}`,
      `Cache hit rate: ${formatPercent(s.cacheHitRate)} · Context: ${formatTokens(s.contextTokens)} of ${formatTokens(this.session.model.contextWindow)}`,
      `Cost: ${formatCost(s.total.cost)}`,
    ].join("\n");
  }
}

function helpText(t: Theme, custom: readonly CommandInfo[] = [], skills: readonly SkillInfo[] = []): string {
  const rows = COMMANDS.map((c) => `${t.fg("accent", `/${c.name}`.padEnd(11))} ${c.description}`);
  const extra = [
    ...custom.map((c) => `${t.fg("accent", `/${c.name}`.padEnd(11))} ${c.description ?? ""}${c.source.scope === "builtin" ? "" : t.fg("faint", ` (${c.source.scope})`)}`),
    ...skills.map((s) => `${t.fg("accent", `/${s.name}`.padEnd(11))} ${t.fg("muted", "skill:")} ${s.description.slice(0, 90)}`),
  ];
  if (extra.length > 0) rows.push("", t.bold("Your commands and skills"), ...extra);
  return [
    t.bold("Commands"),
    ...rows,
    "",
    t.bold("Keys"),
    `${t.fg("accent", "enter".padEnd(11))} send · shift+enter or alt+enter for a new line`,
    `${t.fg("accent", "esc".padEnd(11))} interrupt the reply (work so far is kept)`,
    `${t.fg("accent", "ctrl+c".padEnd(11))} interrupt, clear the input, or press twice to quit`,
    `${t.fg("accent", "tab".padEnd(11))} complete commands and file paths`,
    `${t.fg("accent", "shift+tab".padEnd(11))} cycle the permission mode: ${PERMISSION_MODES.join(" → ")}`,
    "",
    t.bold("Input"),
    `${t.fg("accent", "!command".padEnd(11))} run a shell command yourself; its output goes to Fry with your next message`,
    `${t.fg("accent", "@path".padEnd(11))} attach a file from this folder to your message`,
    "",
    "Typing while Fry works sends your message at the next step.",
  ].join("\n");
}

function isLogged(event: SessionEvent): event is LoggedEvent {
  return "seq" in event;
}

/** Files larger than this are cut when attached with "@". */
const MAX_ATTACHMENT_BYTES = 100 * 1024;

/** Read a file named by an "@" mention: it must be a text file inside `cwd`. */
function readAttachment(cwd: string, token: string): { path: string; abs: string; block: string; complete: boolean } | undefined {
  const abs = resolve(cwd, token);
  const rel = relative(cwd, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  let size: number;
  try {
    const stat = statSync(abs);
    if (!stat.isFile()) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  let bytes: Buffer;
  try {
    const fd = openSync(abs, "r");
    try {
      const buffer = Buffer.alloc(Math.min(size, MAX_ATTACHMENT_BYTES));
      bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  if (bytes.subarray(0, 8192).includes(0)) return undefined;
  let text = bytes.toString("utf8");
  if (size > MAX_ATTACHMENT_BYTES) {
    const cut = text.lastIndexOf("\n");
    if (cut > 0) text = text.slice(0, cut);
    text += `\n… (cut: the first ${Math.round(MAX_ATTACHMENT_BYTES / 1024)} KB of ${Math.round(size / 1024)} KB)`;
  }
  const path = rel.split(sep).join("/");
  return { path, abs, block: attachmentBlock(path, text), complete: size <= MAX_ATTACHMENT_BYTES };
}
