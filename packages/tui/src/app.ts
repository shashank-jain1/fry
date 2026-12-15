import {
  type Effort,
  type EventLog,
  type ModelInfo,
  type ModelProvider,
  modelRef,
  type Session,
  type SessionEvent,
  shortId,
} from "@fry/core";
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  Key,
  matchesKey,
  type OverlayHandle,
  SelectList,
  type SelectItem,
  type Terminal,
  type TUI,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { Banner } from "./banner.js";
import { AssistantMessageView, footerFromEvent, type NoticeLevel, NoticeView, StatusBar, UserMessageView, WorkingIndicator } from "./components.js";
import { formatCost, formatPercent, formatTokens, modelLabel, relativeTime, shortenPath } from "./format.js";
import { Theme } from "./theme.js";
import { viewsForEvents } from "./transcript.js";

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
}

const EFFORTS: Effort[] = ["off", "low", "medium", "high", "max"];

const COMMANDS = [
  { name: "help", description: "Show commands and keys" },
  { name: "model", description: "Pick a model, or /model <name>", argumentHint: "<name>" },
  { name: "effort", description: "Reasoning effort: off, low, medium, high, max", argumentHint: "<level>" },
  { name: "new", description: "Start a new session" },
  { name: "sessions", description: "Open a recent session" },
  { name: "usage", description: "Tokens, cache and cost for this session" },
  { name: "thinking", description: "Show or hide the model's thinking" },
  { name: "exit", description: "Quit Fry" },
];

/** The interactive chat screen. All state comes from session events; the UI only draws them. */
export class ChatApp {
  private readonly opts: ChatAppOptions;
  private readonly theme: Theme;
  private readonly tui: TUI;
  private readonly banner: Banner;
  private readonly transcript = new Container();
  private readonly working: WorkingIndicator;
  private readonly editor: Editor;
  private readonly status: StatusBar;
  private session: Session;
  private unsubscribe?: () => void;
  private current?: AssistantMessageView;
  private ticker?: NodeJS.Timeout;
  private overlay?: OverlayHandle;
  private showThinking = false;
  private lastCtrlC = 0;
  private exit?: () => void;

  constructor(opts: ChatAppOptions) {
    this.opts = opts;
    this.session = opts.session;
    this.theme = opts.theme ?? new Theme();
    this.tui = new TuiMainScreen(opts.terminal);
    this.banner = new Banner(this.theme, {
      version: opts.version,
      model: modelLabel(modelRef(this.session.model)),
      cwd: shortenPath(opts.cwd),
      session: shortId(this.session.id),
      ...(opts.notice ? { notice: opts.notice } : {}),
    });
    this.working = new WorkingIndicator(this.theme);
    this.status = new StatusBar(this.theme);
    this.editor = new Editor(this.tui, {
      borderColor: (s) => this.theme.fg("faint", s),
      selectList: this.theme.selectList(),
    }, { paddingX: 1 });
    this.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(COMMANDS, opts.cwd));
    this.editor.onSubmit = (text) => this.submit(text);

    this.tui.addChild(this.banner);
    this.tui.addChild(this.transcript);
    this.tui.addChild(this.working);
    this.tui.addChild(this.editor);
    this.tui.addChild(this.status);
    this.tui.setFocus(this.editor);
    this.tui.addInputListener((data) => this.handleKey(data));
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

  /** Submit text as if typed. Used by tests and by `fry "prompt"` to send a first message. */
  submit(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.editor.addToHistory(trimmed);
    if (trimmed.startsWith("/")) {
      void this.command(trimmed);
      return;
    }
    void this.session.prompt(trimmed);
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
    this.unsubscribe?.();
    this.session.close();
    this.tui.stop();
    this.exit?.();
  }

  // ── session wiring ─────────────────────────────────────────────

  private attach(session: Session): void {
    this.unsubscribe?.();
    this.session = session;
    this.current = undefined;
    this.transcript.clear();
    for (const view of viewsForEvents(this.theme, session.events(), { showThinking: () => this.showThinking })) {
      this.transcript.addChild(view);
    }
    this.banner.update({ model: modelLabel(modelRef(session.model)), session: shortId(session.id) });
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
    this.refreshStatus();
    this.setTitle();
    this.tui.requestRender();
  }

  private onEvent(event: SessionEvent): void {
    switch (event.type) {
      case "user.message":
        this.transcript.addChild(new UserMessageView(this.theme, event.text));
        this.working.setQueued(this.session.queued);
        this.setTitle();
        break;
      case "assistant.started":
        this.current = new AssistantMessageView(this.theme, { showThinking: () => this.showThinking });
        this.transcript.addChild(this.current);
        this.working.start();
        this.startTicker();
        break;
      case "assistant.delta":
        if (event.kind === "text") this.current?.appendText(event.text);
        else this.current?.appendThinking(event.text);
        this.working.progress(event.kind, event.text.length);
        break;
      case "assistant.message": {
        if (this.current) this.current.finish(footerFromEvent(event), event.parts);
        else this.transcript.addChild(AssistantMessageView.fromEvent(this.theme, event, { showThinking: () => this.showThinking }));
        this.current = undefined;
        this.refreshStatus();
        break;
      }
      case "turn.queued":
        this.working.setQueued(this.session.queued);
        break;
      case "turn.idle":
        this.working.stop();
        this.stopTicker();
        this.refreshStatus();
        break;
      case "model.changed":
        this.banner.update({ model: modelLabel(event.model) });
        this.refreshStatus();
        break;
      default:
        break;
    }
    this.tui.requestRender();
  }

  private startTicker(): void {
    if (this.ticker) return;
    this.ticker = setInterval(() => {
      this.working.tick();
      this.tui.requestRender();
    }, 80);
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = undefined;
  }

  private refreshStatus(): void {
    const stats = this.session.stats();
    this.status.update({
      model: modelRef(this.session.model),
      ...(this.session.effort ? { effort: this.session.effort } : {}),
      contextTokens: stats.contextTokens,
      contextWindow: this.session.model.contextWindow,
      cacheHitRate: stats.cacheHitRate,
      cost: stats.total.cost,
      session: shortId(this.session.id),
    });
  }

  private setTitle(): void {
    const title = this.opts.log.getSession(this.session.id)?.title;
    this.tui.terminal.setTitle(title ? `fry · ${title}` : "fry");
  }

  private notice(level: NoticeLevel, text: string): void {
    this.transcript.addChild(new NoticeView(this.theme, level, text));
    this.tui.requestRender();
  }

  // ── keys ───────────────────────────────────────────────────────

  private handleKey(data: string): { consume: boolean } | undefined {
    if (this.overlay) return undefined;
    if (matchesKey(data, Key.escape) && this.session.busy) {
      this.session.abort();
      return { consume: true };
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
    if (matchesKey(data, Key.ctrl("d")) && this.editor.getText().length === 0) {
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
        return this.notice("info", helpText(this.theme));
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
      default:
        return this.notice("warning", `Unknown command /${name}. Type /help for the list.`);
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
      return this.notice("warning", `${modelRef(model)} needs an API key. Set it in your environment and restart Fry.`);
    }
    this.session.setModel(model);
    this.notice("success", `Model set to ${modelRef(model)}.`);
  }

  private async pickModel(): Promise<void> {
    const provider = this.opts.provider;
    const all = provider.listModels();
    const configured = new Set<string>();
    for (const p of new Set(all.map((m) => m.provider))) {
      const sample = all.find((m) => m.provider === p)!;
      if (await provider.isConfigured(sample)) configured.add(p);
    }
    const items: SelectItem[] = all
      .filter((m) => configured.has(m.provider))
      .map((m) => ({
        value: modelRef(m),
        label: modelRef(m),
        description: `${formatTokens(m.contextWindow)} ctx${m.cost && m.cost.input > 0 ? ` · $${m.cost.input}/$${m.cost.output} per M` : ""}`,
      }));
    if (items.length === 0) return this.notice("warning", "No models are configured.");
    this.showPicker(items, "Pick a model (type to filter)", (value) => void this.selectModel(value));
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

  private showPicker(items: SelectItem[], title: string, onSelect: (value: string) => void): void {
    const list = new SelectList(items, 12, this.theme.selectList());
    const close = () => {
      this.overlay?.hide();
      this.overlay = undefined;
      this.tui.setFocus(this.editor);
      this.tui.requestRender();
    };
    list.onSelect = (item) => {
      close();
      onSelect(item.value);
    };
    list.onCancel = close;
    // Filter as the user types, like a command palette.
    let filter = "";
    const wrapper = {
      render: (width: number) => [this.theme.fg("accent", ` ${title}`) + (filter ? this.theme.fg("muted", `  ${filter}`) : ""), ...list.render(width)],
      handleInput: (data: string) => {
        if (data.length === 1 && data >= " " && data !== "\x7f") {
          filter += data;
          list.setFilter(filter);
        } else if (matchesKey(data, Key.backspace)) {
          filter = filter.slice(0, -1);
          list.setFilter(filter);
        } else {
          list.handleInput(data);
        }
        this.tui.requestRender();
      },
      invalidate: () => list.invalidate(),
    };
    this.overlay = this.tui.showOverlay(wrapper, { width: "70%", minWidth: 40, maxHeight: 16, anchor: "center" });
    this.tui.setFocus(wrapper);
    this.tui.requestRender();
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

function helpText(t: Theme): string {
  const rows = COMMANDS.map((c) => `${t.fg("accent", `/${c.name}`.padEnd(11))} ${c.description}`);
  return [
    t.bold("Commands"),
    ...rows,
    "",
    t.bold("Keys"),
    `${t.fg("accent", "enter".padEnd(11))} send · shift+enter or alt+enter for a new line`,
    `${t.fg("accent", "esc".padEnd(11))} interrupt the reply (work so far is kept)`,
    `${t.fg("accent", "ctrl+c".padEnd(11))} interrupt, clear the input, or press twice to quit`,
    `${t.fg("accent", "tab".padEnd(11))} complete commands and file paths`,
    "",
    "Typing while Fry works queues your message; it runs when the current reply ends.",
  ].join("\n");
}
