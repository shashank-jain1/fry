import { resolve } from "node:path";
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
  UNRESTRICTED,
  UNRESTRICTED_WARNING,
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
  helperCost,
  helperMark,
  helperNow,
  helperTime,
  helpersCommand,
} from "@fry/core";
import { type AgentSpec, agentParts, agentRecipe, type InstallPlan, installPlan, launchable, type MemoryStore, providerRecipe, shellText, changeCommand, workText } from "@fry/core";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { CONTEXT_COMMANDS, runContextCommand } from "./context-commands.js";
import { COMMANDS, INIT_PROMPT, pauseWork, withAttachments } from "./shared.js";
import {
  CombinedAutocompleteProvider,
  type Component,
  Container,
  Editor,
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
import { QuestionPanel } from "./question.js";
import { Banner } from "./banner.js";
import { copyToClipboard } from "./clipboard.js";
import { MODE_DESCRIPTIONS, modeBadge, type NoticeLevel, NoticeView, StatusBar, type QueuedLine, splitAttachments, WorkingIndicator } from "./components.js";
import { Picker, SecretPrompt } from "./picker.js";
import { formatCost, formatPercent, formatTokens, modelLabel, prettyModel, relativeTime, shortenPath } from "./format.js";
import { Theme, type ThemeColors } from "./theme.js";
import { type ThemeInfo, loadThemes, pickTheme } from "./themes.js";
import { ACTIONS, type AppAction, type KeybindingsConfig, KeyMap, loadKeybindings, resolveKeybindings } from "./keybindings.js";
import { qrLines } from "./qr.js";
import { StatusArea, type StatusLineConfig, type StatusLineInput, StatusLineRunner } from "./status-line.js";
import { HelperPanel, HelpersPanel } from "./helpers.js";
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

/** What /remote needs from the CLI (Phase 7 §9): a GUI server on this terminal's session. */
export interface RemoteControl {
  /** Start serving; resolves with the link to open and the address it listens on. */
  start(opts: { host?: string }): Promise<{ url: string; host: string }>;
  stop(): Promise<void>;
  running(): boolean;
  /** Browser streams attached now. */
  viewers(): number;
  /** The terminal moved to another session; browsers follow. */
  switched(previousId: string, session: Session): void;
  /** The link, while running. */
  url(): string | undefined;
}

/** What /live needs from the CLI (Phase 8 §12): Fry Live on this terminal's session. */
export interface LiveControl {
  /** /live with what followed it: start with "<apps|all>", or pause, resume, stop, apps, status. */
  command(arg: string, session: Session): Promise<{ level: "info" | "success" | "warning"; text: string }>;
  /** The status bar's live part, while live control is on. */
  status(): string | undefined;
  /** Called with a listener for status changes (the bar is redrawn). */
  onChange(listener: () => void): void;
  /** The terminal moved to another session: the live tools follow it. */
  switched(previous: Session, session: Session): void;
  /** /voice with what followed it: on, off, talk, status, wake, open (§14.3). */
  voice?(arg: string, session: Session): Promise<{ level: "info" | "success" | "warning"; text: string }>;
  /** /routine with what followed it (Phase 15 §7). */
  routine?(arg: string, session: Session): Promise<{ level: "info" | "success" | "warning"; text: string }>;
  /** /watch with what followed it (Phase 15 §7). */
  watch?(arg: string, session: Session): Promise<{ level: "info" | "success" | "warning"; text: string }>;
  /** /try with what followed it (Phase 16 §1 B). */
  try?(arg: string, session: Session): Promise<{ level: "info" | "success" | "warning"; text: string }>;
  close(): Promise<void>;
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
  /** Move the session between the terminal, the phone, the browser and the voice. */
  places?: {
    /** Send it to the phone. What comes back is why not. */
    phone(session: Session): string | undefined;
    /** The session open elsewhere, let go of there; `atWork` holds what to say to it when it was interrupted. */
    here(current: string): Promise<{ id: string; title?: string; goOn?: string }>;
  };
  /** The last night shift's report, and the answers to it. */
  night?(arg: string): Promise<string>;
  /** Offline mode: whether it is on, and what is used here. */
  offline?: { on: boolean; report(model: ModelInfo): string };
  /** Shown under the banner, e.g. "no API key found: using the demo model". */
  notice?: string;
  /**
   * The theme: a name from the config ("fry", "fry-light", "contrast", "plain" or one of the
   * user's), or a Theme to draw with (tests). Unset means fry, or plain when NO_COLOR is set.
   */
  theme?: Theme | string;
  /** Where the user's themes live: `<configDir>/themes`, one `<name>.json` each. */
  themesDir?: string;
  /** Called with the theme chosen in /theme, so the CLI can save it as "theme" in the config. */
  saveTheme?: (name: string) => void;
  /** App-level key bindings: the parsed keybindings.json, or its path. Unset means the defaults. */
  keybindings?: KeybindingsConfig | string;
  /** A command whose first line of output is drawn below (or instead of) the status line. */
  statusLine?: StatusLineConfig;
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
  /**
   * First run (Phase 6 §6.1): open a welcome picker built from what is really installed.
   * `done` gets the chosen model ref, or undefined when the user kept the demo.
   */
  welcome?: { done: (ref: string | undefined) => void };
  /** `/doctor`: the same checks as `fry doctor`, as text. */
  doctor?: () => Promise<string>;
  /** Every agent Fry knows, installed or not, for /model. */
  agents?: () => AgentSpec[];
  /** Look at PATH again after an install, so a new agent shows up at once. */
  refreshAgents?: () => void;
  /** What Fry remembers (Phase 5 §2), for /memory. */
  memory?: MemoryStore;
  /** The gateway's setup and pairing, for /gateway (Phase 5 §6). */
  gateway?: GatewayControl;
  /** /remote: drive this session from a browser (Phase 7 §9). */
  remote?: RemoteControl;
  /** /live: drive apps on the screen (Phase 8 §12). */
  live?: LiveControl;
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

const EFFORTS: Effort[] = ["off", "low", "medium", "high", "max"];

/** While Fry works: at its next step, after its current work, or at once. */
type SendWhen = "steer" | "next" | "now";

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
  private readonly helpers: HelpersPanel;
  private onPanelClosed?: () => void;
  /** When esc last stopped the work, or was pressed with helpers at work. */
  private lastEsc = 0;
  private readonly workflowPanel: WorkflowPanel;
  private workflow?: { run: WorkflowRun; name: string; off: () => void };
  /** Holds the editor, or the approval panel while a tool call waits for approval. */
  private readonly inputSlot = new Container();
  private readonly editor: Editor;
  private readonly approval: ApprovalPanel;
  private readonly question: QuestionPanel;
  private readonly status: StatusBar;
  /** The built-in status line plus the user's status-line command, if any. */
  private readonly statusArea: StatusArea;
  private readonly statusRunner?: StatusLineRunner;
  private readonly keymap: KeyMap;
  /** Shown once the UI starts: bad theme files, key bindings that could not be used. */
  private readonly startWarnings: string[] = [];
  /** The theme to go back to when the /theme picker closes without a choice. */
  private themePreview?: ThemeColors;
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
  /** How the message being sent is delivered while Fry works. */
  private sendWhen: SendWhen = "steer";
  private exit?: () => void;

  constructor(opts: ChatAppOptions) {
    this.opts = opts;
    this.session = opts.session;
    opts.live?.onChange(() => {
      this.refreshStatus();
      this.tui.requestRender();
    });
    this.theme = this.initialTheme(opts);
    this.keymap = this.initialKeys(opts);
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
      keys: { mode: this.keymap.label("app.cycleMode"), interrupt: this.keymap.label("app.interrupt"), quit: this.keymap.label("app.quit") },
      ...(opts.notice ? { notice: opts.notice } : {}),
      ...(opts.hint && this.session.model.provider === "demo" ? { hint: opts.hint } : {}),
    });
    this.working = new WorkingIndicator(this.theme);
    this.todos = new TodoPanel(this.theme);
    this.helpers = new HelpersPanel(this.theme);
    this.workflowPanel = new WorkflowPanel(this.theme);
    this.status = new StatusBar(this.theme);
    this.statusRunner = this.initialStatusLine(opts);
    this.statusArea = new StatusArea(this.status, this.statusRunner);
    this.builder = this.newBuilder();
    this.editor = new Editor(this.tui, {
      borderColor: (s) => this.theme.fg("faint", s),
      selectList: this.theme.selectList(),
    }, { paddingX: 1 });
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(this.allCommands(), opts.cwd));
    this.editor.onSubmit = (text) => this.submit(text);
    this.approval = new ApprovalPanel(this.theme, { armDelayMs: opts.approvalDelayMs ?? 300 });
    this.approval.onDecision = (callId, answer) => this.decide(callId, answer);
    this.approval.onAllowAll = () => {
      for (const r of [...this.approvals]) if (!r.gate) this.decide(r.callId, { decision: "allow-once" });
    };
    this.question = new QuestionPanel(this.theme, { armDelayMs: opts.approvalDelayMs ?? 300 });
    this.question.onAnswer = (id, answers) => this.session.answer(id, answers);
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
          { component: new VStack([this.working, this.todos, this.helpers, this.workflowPanel, this.inputSlot, this.statusArea]), basis: "auto", shrink: 1, minSize: 3 },
        ]),
      );
    } else {
      this.tui.addChild(this.banner);
      this.tui.addChild(this.transcript);
      this.tui.addChild(this.working);
      this.tui.addChild(this.todos);
      this.tui.addChild(this.helpers);
      this.tui.addChild(this.workflowPanel);
      this.tui.addChild(this.inputSlot);
      this.tui.addChild(this.statusArea);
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
    for (const warning of this.startWarnings.splice(0)) this.notice("warning", warning);
    this.tui.start();
    if (this.opts.welcome) void this.welcomePicker(this.opts.welcome.done);
    return new Promise((resolve) => {
      this.exit = resolve;
    });
  }

  /**
   * Submit text as if typed. Used by tests and by `fry "prompt"` to send a first message.
   * "/name" runs a command, "!command" runs a shell command without the model, and each
   * "@path" naming a file in the working directory attaches that file to the message.
   */
  submit(text: string, when: SendWhen = "steer"): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.editor.addToHistory(trimmed);
    this.sendWhen = when;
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
    this.send(message, when);
  }

  private send(message: string, when: SendWhen): void {
    if (when === "now") void this.session.promptNow(message);
    else void this.session.prompt(message, { when });
  }

  /** Put messages that will not be sent back into the input, ahead of what is typed there. */
  private giveBack(messages: readonly string[]): void {
    if (messages.length === 0) return;
    const typed = this.editor.getExpandedText();
    this.editor.setText([...messages.map((m) => splitAttachments(m).text), ...(typed.trim() ? [typed] : [])].join("\n\n"));
    this.working.setQueued(this.queuedLines());
    this.tui.requestRender();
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
    this.send(`${typed}\n\n<command-expansion name="${name}">\n${expanded}\n</command-expansion>${files}`, this.sendWhen);
  }

  stop(): void {
    if (this.remoteTimer) clearInterval(this.remoteTimer);
    if (this.opts.remote?.running()) void this.opts.remote.stop();
    void this.opts.live?.close();
    this.workflow?.run.abort();
    this.statusRunner?.stop();
    this.stopTicker();
    this.unsubscribe?.();
    this.session.close();
    // Leaving full screen prints the final layout to the normal screen: keep it to the conversation.
    if (isViewportTUI(this.tui)) this.tui.setLayoutRoot(this.history);
    this.tui.stop();
    this.exit?.();
  }

  // ── /remote (Phase 7 §9) ───────────────────────────────────────

  private remoteTimer: ReturnType<typeof setInterval> | undefined;
  private remoteViewers = -1;

  private async remoteCommand(arg: string): Promise<void> {
    const remote = this.opts.remote;
    if (!remote) return this.notice("info", "Remote control is not available here. `fry gui` opens Fry in a window.");
    const words = arg.trim().split(/\s+/).filter(Boolean);
    if (words[0] === "off" || words[0] === "stop") {
      if (!remote.running()) return this.notice("info", "Remote control is not on.");
      await remote.stop();
      if (this.remoteTimer) clearInterval(this.remoteTimer);
      this.remoteTimer = undefined;
      this.refreshStatus();
      return this.notice("success", "Remote control is off. The link no longer works.");
    }
    const hostAt = words.indexOf("--host");
    const host = hostAt >= 0 ? words[hostAt + 1] : undefined;
    if (hostAt >= 0 && !host) return this.notice("warning", "Usage: /remote [--host <address>] | /remote off");
    if (remote.running()) {
      if (host) return this.notice("info", "Remote control is already on. /remote off first to listen elsewhere.");
      return this.showRemote(remote.url() ?? "", false);
    }
    let started: { url: string; host: string };
    try {
      started = await remote.start(host ? { host } : {});
    } catch (error) {
      return this.notice("warning", `Could not start remote control: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.remoteViewers = -1;
    this.remoteTimer = setInterval(() => {
      const n = remote.running() ? remote.viewers() : 0;
      if (n !== this.remoteViewers) {
        this.remoteViewers = n;
        this.refreshStatus();
        this.tui.requestRender();
      }
    }, 1000);
    this.remoteTimer.unref?.();
    this.refreshStatus();
    this.showRemote(started.url, !["127.0.0.1", "localhost", "::1"].includes(started.host));
  }

  private showRemote(url: string, network: boolean): void {
    const t = this.theme;
    const lines = [
      network
        ? t.fg("warning", "Listening on the network: anyone who has this link can drive this session, which can run commands here. The connection is not encrypted; use a network you trust.")
        : "Open this link in a browser on this computer, or through an SSH tunnel:",
      "",
      `  ${url}`,
      "",
      ...(network ? qrLines(url).map((l) => `  ${l}`) : []),
      ...(network ? [""] : []),
      network ? "Scan it with a phone on the same network." : t.fg("muted", "For a phone on the same network: /remote off, then /remote --host 0.0.0.0."),
      t.fg("muted", "The browser and this terminal drive the same session. /remote off stops it."),
    ];
    this.notice("info", lines.join("\n"));
  }

  // ── session wiring ─────────────────────────────────────────────

  private newBuilder(): TranscriptBuilder {
    return new TranscriptBuilder(this.theme, this.transcript, { showThinking: () => this.showThinking });
  }

  /** Another place took the session: it is closed there and then, and a new one is on the screen. */
  letGo(to: string): void {
    this.session.close();
    this.attach(this.opts.newSession(this.session.model));
    this.notice("info", `It goes on in ${to} now. This is a new session; /here brings the other one back.`);
  }

  private attach(session: Session): void {
    this.unsubscribe?.();
    // Browsers on /remote follow the terminal to its new session.
    if (this.session && this.session !== session && this.opts.remote?.running()) this.opts.remote.switched(this.session.id, session);
    if (this.session && this.session !== session) this.opts.live?.switched(this.session, session);
    this.session = session;
    this.agentReported = undefined;
    this.transcript.clear();
    this.builder = this.newBuilder();
    for (const event of session.events()) this.builder.logged(event);
    this.builder.finishReplay();
    this.approvals = [...(session.pendingApprovals ?? [])];
    this.syncInput();
    this.updateTodos();
    this.updateHelpers();
    this.banner.update({ model: this.modelText(), session: shortId(session.id) });
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
    const unsent = session.takeLeftover();
    if (unsent.length > 0) {
      this.giveBack(unsent);
      this.notice("info", `${unsent.length === 1 ? "A message was" : `${unsent.length} messages were`} still waiting when this session ended. ${unsent.length === 1 ? "It is" : "They are"} back in the input: press enter to send.`);
    }
    this.refreshStatus();
    this.setTitle();
    this.tui.requestRender();
  }

  private onEvent(event: SessionEvent): void {
    // Every logged event goes to the same builder a replay uses, so both draw the same lines.
    if (isLogged(event)) this.builder.logged(event);
    switch (event.type) {
      case "user.message":
        this.working.setQueued(this.queuedLines());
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
      case "helper.changed":
      case "helper.ended":
      case "helper.dropped":
        this.updateHelpers();
        this.refreshStatus();
        if (!this.session.busy && !this.workflow) this.rest();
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
      case "question.asked":
      case "question.closed":
        this.syncInput();
        break;
      case "assumption.made":
        this.notice("info", `Fry assumes: ${event.assumption.assumed}\n${event.assumption.question} If you want something else (${event.assumption.options.join(", ")}): /change <what you want>`);
        break;
      case "turn.queued":
        this.working.setQueued(this.queuedLines());
        break;
      case "turn.idle":
        if (!this.workflow) {
          this.working.stop();
          this.rest();
        }
        // Approvals of a running workflow, or of helpers at work, outlive the chat turn.
        {
          const open = new Set(this.session.pendingApprovals?.map((r) => r.callId));
          const left = this.approvals.filter((r) => open.has(r.callId) || this.isWorkflowApproval(r.callId));
          if (left.length !== this.approvals.length) {
            this.approvals = left;
            this.syncInput();
          }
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
  private queuedLines(): QueuedLine[] {
    const edit = this.keymap.label("app.takeBack");
    return this.session.waiting.map((m) => ({ text: splitAttachments(m.text).text, steer: m.when === "steer" && this.session.steerable, ...(edit === "unbound" ? {} : { hint: `${edit === "up" ? "↑" : edit} to edit` }) }));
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
    const below = [this.working, this.todos, this.helpers, this.workflowPanel, this.inputSlot, this.statusArea].reduce((n, c) => n + c.render(width).length, 0);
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
      ...(this.opts.remote?.running() ? { remote: remoteText(this.opts.remote.viewers()) } : {}),
      ...(this.opts.offline?.on ? { offline: true } : {}),
      ...(this.opts.live?.status() ? { live: this.opts.live.status()! } : {}),
    });
    // Throttled: the command runs at most every 300 ms however often this is called.
    this.statusRunner?.request();
  }

  private updateHelpers(): void {
    this.helpers.update(this.session.helpers);
  }

  /** The clocks of helpers at work go on after the turn. */
  private rest(): void {
    if (this.session.helpersAtWork.length === 0) this.stopTicker();
    else this.startTicker();
  }

  // ── helpers ────────────────────────────────────────────────────

  private async helpersCommand(arg: string): Promise<void> {
    const { session } = this;
    if (arg || session.helpers.length === 0) {
      if (/^(open\s+)?t\d+$/i.test(arg)) return this.openHelper(arg.replace(/^open\s+/i, "").toLowerCase());
      const { level, text } = await helpersCommand(session, arg);
      this.notice(level, text);
      return this.updateHelpers();
    }
    const items = session.helpers.map((h) => ({ value: h.id, label: `${helperMark(h)} ${h.id} · ${h.description}`, description: [h.agent, helperTime(h), helperCost(h), helperNow(h)].filter(Boolean).join(" · ") }));
    this.showPicker(items, "Helpers", (id) => this.openHelper(id), { hint: "enter open · esc close · /helpers stop t1, take t1, go t1, drop t1" });
  }

  /** Follow one helper's conversation, and talk to it, while everything else goes on. */
  private openHelper(id: string): void {
    const { session } = this;
    const view = () => session.helpers.find((h) => h.id === id);
    if (!view()) return this.notice("warning", `There is no helper ${id}.`);
    const transcript = new Container();
    const builder = new TranscriptBuilder(this.theme, transcript, { showThinking: () => this.showThinking });
    let seen = 0;
    let child: Session | undefined;
    let unfollow: (() => void) | undefined;
    const add = (e: LoggedEvent) => {
      if (e.seq <= seen) return;
      seen = e.seq;
      builder.logged(e);
    };
    // It gets another session object each time it goes on, with the same log.
    const follow = () => {
      const now = session.helperSession(id);
      const key = view()?.childId;
      if (now === child && seen > 0) return;
      unfollow?.();
      child = now;
      unfollow = now?.subscribe((e) => {
        if (isLogged(e)) add(e);
        else if (e.type === "assistant.started") builder.assistantStarted();
        else if (e.type === "assistant.delta") builder.assistantDelta(e.kind, e.text);
        else if (e.type === "tool.pending") builder.toolPending(e.callId, e.name);
        else if (e.type === "tool.started") builder.toolStarted(e.call);
        else if (e.type === "tool.progress") builder.toolProgress(e.callId, e.text);
        else if (e.type === "agent.tool.progress") builder.agentTool(e.tool);
        this.tui.requestRender();
      });
      if (key) for (const e of this.opts.log.events(key)) add(e);
    };
    follow();
    const changes = session.subscribe((e) => {
      if (e.type === "helper.changed" && e.helper.id === id) follow();
    });
    const panel = new HelperPanel(this.theme, { view, transcript, rows: () => Math.floor((this.tui.terminal.rows || 24) * 0.6) });
    panel.onSend = (text) => {
      void helpersCommand(session, text === "/stop" ? `stop ${id}` : `send ${id} ${text}`).then(({ level, text: answer }) => this.notice(level, answer));
    };
    panel.onClose = () => this.closePanel();
    this.showPanel(panel);
    this.onPanelClosed = () => {
      changes();
      unfollow?.();
    };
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
    const asked = this.session.pendingQuestions?.[0];
    if (asked) this.question.show(asked);
    else this.question.clear();
    // An approval comes first; a picker waits under it and comes back after.
    const target: Component = next ? this.approval : (this.panel ?? (asked ? this.question : this.editor));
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
    return withAttachments(this.opts.cwd, text);
  }

  private cycleMode(): void {
    const modes = PERMISSION_MODES;
    const next = modes[(modes.indexOf(this.session.mode) + 1) % modes.length];
    if (next) this.session.setMode(next);
  }

  private handleKey(data: string): { consume: boolean } | undefined {
    const keys = this.keymap;
    if (this.panel && this.approvals.length === 0) {
      // ctrl+c closes a picker like esc does; a second and third press then quit as usual.
      if (keys.matches(data, "app.quit")) {
        this.closePanel();
        return { consume: true };
      }
      return undefined;
    }
    if (keys.matches(data, "app.cycleMode")) {
      this.cycleMode();
      return { consume: true };
    }
    if (keys.matches(data, "app.interrupt")) {
      // With an approval on screen, esc belongs to the panel: it denies, or leaves the feedback input.
      if (this.approvals.length > 0 || this.inputSlot.children[0] === this.question) return undefined;
      if (this.session.busy || this.session.shellRunning) {
        this.giveBack(this.session.abort());
        this.lastEsc = Date.now();
        const left = this.session.helpersAtWork;
        if (left.length > 0) this.notice("info", `${left.map((h) => h.id).join(", ")} still work${left.length === 1 ? "s" : ""}. Esc again stops ${left.length === 1 ? "it" : "them"}, too.`);
        return { consume: true };
      }
      if (this.session.helpersAtWork.length > 0 && !this.editor.isShowingAutocomplete()) {
        if (Date.now() - this.lastEsc < 2000) {
          this.lastEsc = 0;
          this.notice("info", `Stopped ${this.session.stopHelpers().join(", ")}. What they did is kept: /helpers.`);
        } else {
          this.lastEsc = Date.now();
          this.notice("info", `Esc again stops the helpers at work (${this.session.helpersAtWork.map((h) => h.id).join(", ")}).`);
        }
        return { consume: true };
      }
      if (this.workflow) {
        this.workflow.run.abort();
        return { consume: true };
      }
      return undefined;
    }
    if (keys.matches(data, "app.quit")) {
      if (this.session.busy) {
        this.giveBack(this.session.abort());
      } else if (this.editor.getText().length > 0) {
        this.editor.setText("");
      } else if (Date.now() - this.lastCtrlC < 1500) {
        this.stop();
      } else {
        this.lastCtrlC = Date.now();
        const left = this.session.helpersAtWork.length;
        this.notice("info", `Press ctrl+c again to quit.${left > 0 ? ` ${left === 1 ? "One helper still works" : `${left} helpers still work`}; next time, /helpers go … goes on with what they have.` : ""}`);
      }
      return { consume: true };
    }
    if (keys.matches(data, "app.exit") && this.inputSlot.children[0] === this.editor && this.editor.getText().length === 0) {
      this.stop();
      return { consume: true };
    }
    if (this.inputSlot.children[0] === this.editor) {
      if (keys.matches(data, "app.takeBack") && this.editor.getText().length === 0) {
        const message = this.session.takeBack();
        if (message !== undefined) {
          this.giveBack([message]);
          return { consume: true };
        }
      }
      const when = keys.matches(data, "app.sendNext") ? "next" : keys.matches(data, "app.sendNow") ? "now" : undefined;
      if (when && this.editor.getText().trim()) {
        const text = this.editor.getExpandedText();
        this.editor.setText("");
        this.submit(text, when);
        return { consume: true };
      }
    }
    // Keys that open a picker or a list: only while the editor has the input.
    if (this.approvals.length === 0) {
      const run: [AppAction, () => void][] = [
        ["app.modelPicker", () => void this.pickModel()],
        ["app.sessions", () => this.pickSession()],
        ["app.toggleThinking", () => this.toggleThinking()],
        ["app.todos", () => this.showTodos()],
        ["app.helpers", () => void this.helpersCommand("")],
      ];
      for (const [action, fn] of run) {
        if (!keys.matches(data, action)) continue;
        fn();
        return { consume: true };
      }
    }
    return undefined;
  }

  // ── themes, keys and the status-line command (Phase 6 §5) ───────

  private initialTheme(opts: ChatAppOptions): Theme {
    if (opts.theme instanceof Theme) {
      if (opts.themesDir) this.startWarnings.push(...loadThemes(opts.themesDir).warnings);
      return opts.theme;
    }
    const { themes, warnings } = loadThemes(opts.themesDir);
    this.startWarnings.push(...warnings);
    const picked = pickTheme(themes, opts.theme);
    if (picked.warning) this.startWarnings.push(picked.warning);
    return new Theme(picked.theme.palette, undefined, { name: picked.theme.name, ...(picked.theme.colorless ? { colorless: true } : {}) });
  }

  private initialKeys(opts: ChatAppOptions): KeyMap {
    let config: KeybindingsConfig = {};
    let source = "keybindings.json";
    if (typeof opts.keybindings === "string") {
      const loaded = loadKeybindings(opts.keybindings);
      this.startWarnings.push(...loaded.warnings);
      config = loaded.config;
      source = opts.keybindings;
    } else if (opts.keybindings) {
      config = opts.keybindings;
    }
    const resolved = resolveKeybindings(config, source);
    this.startWarnings.push(...resolved.warnings);
    const keymap = new KeyMap(resolved);
    keymap.installScrollKeys();
    return keymap;
  }

  private initialStatusLine(opts: ChatAppOptions): StatusLineRunner | undefined {
    const config = opts.statusLine;
    if (!config) return undefined;
    if (typeof config.command !== "string" || !config.command.trim()) {
      this.startWarnings.push('statusLine needs a "command" to run; it is ignored.');
      return undefined;
    }
    let position = config.position ?? "below";
    if (position !== "below" && position !== "replace") {
      this.startWarnings.push(`statusLine.position is "below" or "replace", not ${JSON.stringify(position)}; using "below".`);
      position = "below";
    }
    return new StatusLineRunner(
      { command: config.command, position },
      {
        cwd: opts.cwd,
        input: () => this.statusLineInput(),
        onOutput: () => this.tui.requestRender(),
        onWarning: (text) => this.notice("warning", text),
      },
    );
  }

  private statusLineInput(): StatusLineInput {
    const stats = this.session.stats();
    const window = this.session.model.contextWindow;
    return {
      session_id: this.session.id,
      model: { id: modelRef(this.session.model), display_name: this.modelText() },
      workspace: { current_dir: this.opts.cwd, project_dir: this.opts.cwd },
      cost: { total_cost_usd: stats.total.cost },
      context: { used_percent: window > 0 ? Math.round(Math.min(stats.contextTokens / window, 1) * 1000) / 10 : null },
      mode: this.session.mode,
      version: this.opts.version,
    };
  }

  private toggleThinking(): void {
    this.showThinking = !this.showThinking;
    for (const child of this.transcript.children) child.invalidate();
    this.notice("info", this.showThinking ? "Showing thinking." : "Hiding thinking.");
  }

  /** Draw everything with other colours: components read the palette at render time. */
  private setThemeColors(colors: ThemeColors): void {
    this.theme.use(colors);
    this.tui.invalidate();
    this.editor.invalidate();
    this.approval.invalidate();
    this.question.invalidate();
    this.panel?.invalidate();
    this.tui.requestRender(true);
  }

  /** /theme: a picker that previews each theme as the selection moves; /theme <name> sets one. */
  private themeCommand(arg: string): void {
    // Read the folder again, so a theme file written since start shows up.
    const { themes, warnings } = loadThemes(this.opts.themesDir);
    if (warnings.length > 0) this.notice("warning", warnings.join("\n"));
    const choose = (theme: ThemeInfo) => {
      this.setThemeColors(theme);
      let saved = "";
      try {
        if (this.opts.saveTheme) {
          this.opts.saveTheme(theme.name);
          saved = " Saved for next time.";
        }
      } catch (error) {
        return this.notice("warning", `Using the ${theme.name} theme, but it could not be saved: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.notice("success", `Using the ${theme.name} theme.${saved}`);
    };
    if (arg) {
      const theme = themes.find((t) => t.name === arg);
      if (!theme) return this.notice("warning", `There is no theme called "${arg}". Themes: ${themes.map((t) => t.name).join(", ")}.`);
      return choose(theme);
    }
    const current = this.theme.name;
    const items: SelectItem[] = themes.map((t) => ({ value: t.name, label: t.name, description: `${t.description}${t.name === current ? " · current" : ""}` }));
    const before = this.theme.colors();
    this.showPicker(
      items,
      `Themes · ${themes.length} · ${this.opts.themesDir ? `add your own in ${shortenPath(this.opts.themesDir)}` : "built-in"}`,
      (name) => {
        const theme = themes.find((t) => t.name === name);
        if (theme) choose(theme);
      },
      {
        selected: current,
        hint: `↑↓ preview · enter use it · esc keep ${current}`,
        onHighlight: (name) => {
          const theme = themes.find((t) => t.name === name);
          if (theme) this.setThemeColors(theme);
        },
      },
    );
    // Set after the picker opens: closing it without enter puts this back.
    this.themePreview = before;
  }

  /** /keys: every app action and its key. */
  private keysText(): string {
    const t = this.theme;
    const fullscreen = isViewportTUI(this.tui);
    const rows = (Object.keys(ACTIONS) as AppAction[]).map((action) => {
      const info = ACTIONS[action] as { description: string; fullscreenOnly?: boolean };
      const label = this.keymap.label(action);
      const note = info.fullscreenOnly && !fullscreen ? t.fg("faint", " (full screen only)") : "";
      return `${t.fg("accent", action.padEnd(20))} ${(label === "unbound" ? t.fg("faint", label.padEnd(14)) : t.fg("gold", label.padEnd(14)))} ${t.fg("muted", info.description)}${note}`;
    });
    const where = typeof this.opts.keybindings === "string" ? shortenPath(this.opts.keybindings) : "keybindings.json in Fry's config folder";
    return [
      t.bold("Keys"),
      ...rows,
      "",
      t.fg("faint", `Change them in ${where}: { "bindings": { "app.interrupt": "ctrl+g" } }. The editor's own keys (enter, shift+enter, tab, ctrl+a, …) stay as they are.`),
    ].join("\n");
  }

  // ── commands ───────────────────────────────────────────────────

  private async command(line: string): Promise<void> {
    const [name = "", ...rest] = line.slice(1).split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (name) {
      case "help":
        return this.notice("info", helpText(this.theme, this.opts.commands, this.opts.skills, this.keymap));
      case "exit":
      case "quit":
        return this.stop();
      case "new":
      case "clear":
        if (this.session.busy) return this.notice("warning", "Wait for the current reply, or press esc first.");
        this.session.close();
        this.attach(this.opts.newSession(this.session.model));
        return this.notice("success", "New session started.");
      case "phone": {
        const problem = this.opts.places ? this.opts.places.phone(this.session) : "There is no phone to send it to here.";
        return this.notice(problem ? "warning" : "info", problem ?? "Sending it to your phone …");
      }
      case "here": {
        if (!this.opts.places) return this.notice("warning", "Sessions cannot be moved here.");
        if (this.session.busy) return this.notice("warning", "Wait for the current reply, or press esc first.");
        let next: Session;
        let moved: { id: string; title?: string; goOn?: string };
        try {
          moved = await this.opts.places.here(this.session.id);
          next = this.opts.openSession(moved.id, this.session.model);
        } catch (error) {
          return this.notice("warning", error instanceof Error ? error.message : String(error));
        }
        this.session.close();
        this.attach(next);
        this.notice("success", `“${moved.title ?? "The session"}” is here now.`);
        if (moved.goOn) this.submit(moved.goOn);
        return;
      }
      case "night":
        return this.notice("info", (await this.opts.night?.(arg)) ?? "Night shifts are not available here.");
      case "offline":
        return this.notice("info", this.opts.offline?.report(this.session.model) ?? "Start Fry with --offline to keep everything on this computer.");
      case "change": {
        const said = changeCommand(this.session, arg);
        return said ? this.notice("info", said) : undefined;
      }
      case "status":
        return this.notice("info", workText(this.session));
      case "pause":
        return this.notice("info", pauseWork(this.session));
      case "btw": {
        if (!arg) return this.notice("info", "Usage: /btw <question>");
        const { session } = this;
        this.notice("info", `On the side: ${arg}`);
        void session.aside(arg).then(
          (answer) => session === this.session && this.notice("info", `↳ ${arg}\n\n${answer}`),
          (error: unknown) => this.notice("warning", `No answer to "${arg}": ${error instanceof Error ? error.message : String(error)}`),
        );
        return;
      }
      case "next":
      case "now":
        if (!arg) return this.notice("info", `Usage: /${name} <message>`);
        return this.submit(line.slice(1 + name.length), name === "next" ? "next" : "now");
      case "thinking":
        return this.toggleThinking();
      case "theme":
        return this.themeCommand(arg);
      case "keys":
        return this.notice("info", this.keysText());
      case "usage":
        return this.notice("info", this.usageText());
      case "receipt":
        return this.notice("info", this.session.receipt(arg));
      case "taste": {
        const { session } = this;
        if (!arg) this.notice("info", "Looking at your corrections …");
        void session.tasteCommand(arg).then(
          (text) => session === this.session && this.notice("info", text),
          (error: unknown) => this.notice("warning", error instanceof Error ? error.message : String(error)),
        );
        return;
      }
      case "project": {
        const { level, text } = this.session.projectCommands(arg);
        return this.notice(level, text);
      }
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
      case "helpers":
        return void this.helpersCommand(arg);
      case "agents":
        return this.agentsHub();
      case "memory":
        return void this.memoryCommand(arg);
      case "doctor": {
        if (!this.opts.doctor) return this.notice("info", "Run `fry doctor` in a terminal.");
        this.notice("info", "Checking…");
        return void this.opts.doctor().then(
          (text) => this.notice("info", text),
          (error: unknown) => this.notice("warning", `The checks failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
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
      case "remote":
        return void this.remoteCommand(arg);
      case "voice": {
        const live = this.opts.live;
        if (!live?.voice) return this.notice("info", "Voice is not available here. It works with live control: `fry live --apps <apps> --voice`.");
        return void live.voice(arg, this.session).then(
          (out) => {
            this.notice(out.level, out.text);
            this.refreshStatus();
          },
          (error: unknown) => this.notice("warning", error instanceof Error ? error.message : String(error)),
        );
      }
      case "routine":
      case "watch":
      case "try":
      case "live": {
        const live = this.opts.live;
        const run = name === "live" ? live?.command : name === "try" ? live?.try : name === "watch" ? live?.watch : live?.routine;
        if (!live || !run) return this.notice("info", "Live control is not available here. Run `fry live --apps <apps>` in a terminal.");
        return void run.call(live, arg, this.session).then(
          (out) => {
            this.notice(out.level, out.text);
            this.refreshStatus();
          },
          (error: unknown) => this.notice("warning", error instanceof Error ? error.message : String(error)),
        );
      }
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
      const all: PermissionMode[] = [...PERMISSION_MODES, UNRESTRICTED];
      const rows = all.map(
        (m) => `${modeBadge(this.theme, m)}${" ".repeat(Math.max(1, 14 - m.length))}${this.theme.fg("muted", MODE_DESCRIPTIONS[m])}${m === mode ? this.theme.fg("faint", "  (current)") : ""}`,
      );
      return this.notice("info", [`Mode is ${mode}. ${this.keymap.keys("app.cycleMode").length > 0 ? `${this.keymap.label("app.cycleMode")} cycles modes, or` : "Use"} /mode <name>.`, ...rows].join("\n"));
    }
    const [name, sure] = arg.split(/\s+/);
    if (name === UNRESTRICTED && mode !== UNRESTRICTED) {
      // Typed twice on purpose: this one switches off what protects the computer.
      if (sure !== "yes") return this.notice("warning", `${UNRESTRICTED_WARNING}\nTo turn it on for this session: /mode unrestricted yes`);
      return this.session.setMode(UNRESTRICTED);
    }
    if (![...PERMISSION_MODES, UNRESTRICTED].includes(arg as PermissionMode)) return this.notice("warning", `Mode must be one of: ${[...PERMISSION_MODES, UNRESTRICTED].join(", ")}.`);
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

  /**
   * The first-run picker: installed agents, providers that already have a key, local Ollama,
   * a way to add a key, and the demo. Every entry comes from what is on this machine.
   */
  private async welcomePicker(done: (ref: string | undefined) => void): Promise<void> {
    const provider = this.opts.provider;
    const items: SelectItem[] = [];
    for (const a of this.opts.agents?.() ?? []) {
      if (a.status === "ready") items.push({ value: `agent/${a.id}`, label: `Use ${a.name}`, description: `installed here · Fry drives it as the model (agent/${a.id})` });
    }
    const byProvider = new Map<string, ModelInfo>();
    for (const m of provider.listModels()) if (m.provider !== "agent" && m.provider !== "demo" && !byProvider.has(m.provider)) byProvider.set(m.provider, m);
    for (const [p, m] of byProvider) {
      if (p === "ollama") items.push({ value: modelRef(m), label: "Use local Ollama models", description: `found ${modelRef(m)} and others` });
      else if (await provider.isConfigured(m)) items.push({ value: modelRef(m), label: `Use ${p}`, description: `a key is already set · ${modelRef(m)}` });
    }
    items.push({ value: "setup", label: "Add an API key…", description: "Anthropic, OpenAI, Gemini, OpenRouter and about 40 more; the key is typed hidden" });
    items.push({ value: "demo", label: "Try the offline demo", description: "no key, no network; esc does the same" });
    let settled = false;
    const finish = (ref: string | undefined) => {
      if (settled) return;
      settled = true;
      done(ref);
    };
    this.showPicker(
      items,
      "Welcome to Fry · how should it run models?",
      (value) => {
        if (value === "demo") return finish(undefined);
        if (value === "setup") {
          finish(undefined);
          return void this.pickModel();
        }
        finish(value);
        void this.selectModel(value);
      },
      { hint: "enter chooses · esc keeps the demo · /model changes it any time", onBack: () => finish(undefined) },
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
      const { file, args, ...how } = launchable(command[0]!, command.slice(1));
      const child = spawn(file, args, { ...how, cwd: this.opts.cwd, stdio: "inherit" });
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
      // Opened before the current one closes: a session open in another Fry (or GUI) is refused.
      let next: Session;
      try {
        next = this.opts.openSession(id, this.session.model);
      } catch (error) {
        return this.notice("warning", error instanceof Error ? error.message : String(error));
      }
      this.session.close();
      this.attach(next);
      this.notice("success", "Session resumed.");
    });
  }

  private showPicker(items: SelectItem[], title: string, onSelect: (value: string) => void, opts: { selected?: string; hint?: string; onBack?: () => void; onHighlight?: (value: string) => void } = {}): void {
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
    if (opts.onHighlight) picker.onHighlight = (item) => opts.onHighlight!(item.value);
    this.showPanel(picker);
  }

  /** Open a picker or prompt in place of the input box. */
  private showPanel(panel: Component): void {
    this.onPanelClosed?.();
    this.onPanelClosed = undefined;
    this.panel = panel;
    this.syncInput();
  }

  private closePanel(): void {
    this.panel = undefined;
    this.onPanelClosed?.();
    this.onPanelClosed = undefined;
    // Closing the /theme picker any way but enter puts the previous theme back.
    if (this.themePreview) {
      const before = this.themePreview;
      this.themePreview = undefined;
      this.setThemeColors(before);
    }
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

function helpText(t: Theme, custom: readonly CommandInfo[] = [], skills: readonly SkillInfo[] = [], keys?: KeyMap): string {
  const key = (action: AppAction, fallback: string) => (keys ? keys.label(action) : fallback).padEnd(11);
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
    `${t.fg("accent", key("app.sendNext", "alt+n"))} while Fry works: send after the current work`,
    `${t.fg("accent", key("app.takeBack", "up"))} with an empty input: take back the last waiting message`,
    `${t.fg("accent", key("app.interrupt", "esc"))} interrupt the reply (work so far is kept); waiting messages come back`,
    `${t.fg("accent", key("app.quit", "ctrl+c"))} interrupt, clear the input, or press twice to quit`,
    `${t.fg("accent", "tab".padEnd(11))} complete commands and file paths`,
    `${t.fg("accent", key("app.cycleMode", "shift+tab"))} cycle the permission mode: ${PERMISSION_MODES.join(" → ")}`,
    `${t.fg("faint", "/keys lists every key binding.")}`,
    "",
    t.bold("Input"),
    `${t.fg("accent", "!command".padEnd(11))} run a shell command yourself; its output goes to Fry with your next message`,
    `${t.fg("accent", "@path".padEnd(11))} attach a file from this folder to your message`,
    "",
    "Typing while Fry works sends your message at the next step. /next waits for the end; /now does not wait.",
  ].join("\n");
}

function isLogged(event: SessionEvent): event is LoggedEvent {
  return "seq" in event;
}

function remoteText(viewers: number): string {
  return `remote: ${viewers} viewer${viewers === 1 ? "" : "s"}`;
}
