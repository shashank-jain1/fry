import { api, type CommandResult, type Info, login, type SessionRow } from "./api.js";
import { ChatView, toggleSidePanel } from "./chat.js";
import { ago, append, clear, h, icon, shortPath } from "./dom.js";
import { boardView, gatewaySheet, memorySheet, runViewer, workflowsView } from "./extra.js";
import { type PickItem, closeLayer, layerOpen, picker, report, sheet, toast } from "./sheets.js";

/**
 * Fry's GUI (Phase 7 §5): a sidebar of sessions, the chat, and the board and workflow views.
 * Routes live in the address's fragment: #/s/<id>, #/board, #/workflows, #/run/<id>.
 */

const THEMES = [
  { name: "system", label: "Match the system" },
  { name: "fry", label: "Fry (dark)" },
  { name: "fry-light", label: "Fry light" },
  { name: "contrast", label: "High contrast" },
  { name: "plain", label: "Plain" },
];

class App {
  info!: Info;
  showThinking = localStorage.getItem("fry.thinking") === "1";
  private chat: ChatView | undefined;
  private readonly sidebar = h("nav", { class: "sidebar", "aria-label": "Sessions" });
  private readonly main = h("main", { class: "main" });
  private readonly sideSlot = h("div", { class: "side-slot" });
  private readonly list = h("div", { class: "session-list" });
  private readonly search = h("input", { type: "search", class: "search", placeholder: "Search sessions", "aria-label": "Search sessions" });
  private sessions: SessionRow[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;

  async start(): Promise<void> {
    try {
      await login();
      this.info = await api.get<Info>("info");
    } catch (error) {
      document.body.replaceChildren(h("div", { class: "signin" }, h("h1", { text: "Fry" }), h("p", { text: (error as Error).message || "Open the link `fry serve` printed." }), h("p", { class: "muted", text: "Run `fry gui` to open a new window." })));
      return;
    }
    this.applyTheme(localStorage.getItem("fry.theme") ?? this.info.theme ?? "system");
    this.layout();
    window.addEventListener("hashchange", () => void this.route());
    document.addEventListener("keydown", (e) => this.onKey(e));
    await this.refreshSessions();
    await this.route();
    if ("Notification" in window && Notification.permission === "default" && this.info.local) {
      // Asked once, from a click, so the browser shows the prompt.
      document.addEventListener("click", () => void Notification.requestPermission().catch(() => {}), { once: true });
    }
  }

  private layout(): void {
    const newButton = h("button", { type: "button", class: "new", title: "New session" }, icon("plus"), h("span", { text: "New" }));
    newButton.addEventListener("click", () => this.newSession());
    newButton.disabled = !this.info.canOpen;
    this.search.addEventListener("input", () => {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(() => void this.refreshSessions(), 200);
    });
    const nav = (label: string, iconName: string, route: string) => {
      const b = h("button", { type: "button", class: "nav", "data-route": route }, icon(iconName), h("span", { text: label }));
      b.addEventListener("click", () => (location.hash = route));
      return b;
    };
    const settings = h("button", { type: "button", class: "nav" }, icon("gear"), h("span", { text: "Theme" }));
    settings.addEventListener("click", () => this.pickTheme());
    const menuButton = h("button", { type: "button", class: "icon-button only-narrow", title: "Sessions" }, icon("menu"));
    menuButton.addEventListener("click", () => {
      document.body.classList.remove("show-side");
      document.body.classList.toggle("show-sidebar");
    });
    const panelButton = h("button", { type: "button", class: "icon-button", title: "Show or hide the details panel" }, icon("panel"));
    panelButton.addEventListener("click", toggleSidePanel);
    append(this.sidebar, [
      h("div", { class: "brand" }, h("span", { class: "logo", text: "Fry" }), h("span", { class: "version", text: this.info.version }), this.info.kind === "remote" ? h("span", { class: "badge", text: "remote" }) : null),
      h("div", { class: "side-actions" }, newButton),
      this.info.kind === "serve" ? this.search : null,
      this.list,
      h("div", { class: "side-nav" }, nav("Board", "board", "#/board"), nav("Workflows", "flow", "#/workflows"), settings),
    ]);
    // Drawers over the chat (sessions, details) close on a click beside them.
    this.main.addEventListener("click", () => document.body.classList.remove("show-sidebar", "show-side"));
    document.body.replaceChildren(h("div", { class: "topbar only-narrow" }, menuButton, h("span", { class: "logo", text: "Fry" }), panelButton), h("div", { class: "app" }, this.sidebar, this.main, this.sideSlot), h("div", { id: "toasts", role: "status", "aria-live": "polite" }));
  }

  async refreshSessions(): Promise<void> {
    const q = this.search.value.trim();
    try {
      if (q) {
        const r = await api.get<{ hits: { sessionId: string; snippet: string; title?: string; cwd: string; ts: number }[] }>(`sessions?q=${encodeURIComponent(q)}&limit=40`);
        clear(this.list);
        for (const hit of r.hits) {
          const row = h("button", { type: "button", class: "session" }, h("span", { class: "s-title", text: hit.title ?? hit.sessionId }), h("span", { class: "s-snippet", text: hit.snippet.replace(/\s+/g, " ") }), h("span", { class: "s-meta", text: `${shortPath(hit.cwd, this.info.home)} · ${ago(hit.ts)}` }));
          row.addEventListener("click", () => (location.hash = `#/s/${hit.sessionId}`));
          this.list.append(row);
        }
        if (r.hits.length === 0) this.list.append(h("div", { class: "muted pad", text: "No session mentions that." }));
        return;
      }
      const r = await api.get<{ sessions: SessionRow[] }>("sessions?limit=80");
      this.sessions = r.sessions;
    } catch (error) {
      toast("warning", (error as Error).message);
      return;
    }
    this.drawList();
  }

  private drawList(): void {
    clear(this.list);
    let group = "";
    const current = this.chat?.id;
    for (const s of this.sessions) {
      const day = dayLabel(s.updatedAt);
      if (day !== group) {
        group = day;
        this.list.append(h("div", { class: "group", text: day }));
      }
      const row = h(
        "button",
        { type: "button", class: `session${s.id === current ? " active" : ""}`, title: `${s.cwd}\n${s.model}` },
        h("span", { class: "s-title" }, s.live ? h("span", { class: "live", title: "Open in this window" }) : null, s.elsewhere ? h("span", { class: "elsewhere", title: `Open in another Fry (pid ${s.elsewhere})`, text: "⧉" }) : null, h("span", { text: s.title ?? "Untitled" })),
        h("span", { class: "s-meta", text: `${shortPath(s.cwd, this.info.home)} · ${ago(s.updatedAt)}` }),
      );
      row.addEventListener("click", () => {
        location.hash = `#/s/${s.id}`;
        document.body.classList.remove("show-sidebar");
      });
      this.list.append(row);
    }
    if (this.sessions.length === 0) this.list.append(h("div", { class: "muted pad", text: this.info.canOpen ? "No sessions yet. Start one with New." : "" }));
  }

  private async route(): Promise<void> {
    const hash = location.hash.replace(/^#/, "");
    const [, kind, id] = hash.split("/");
    for (const b of this.sidebar.querySelectorAll<HTMLElement>(".nav[data-route]")) b.classList.toggle("active", `#/${kind}` === b.dataset.route);
    if (kind === "s" && id) return this.openChat(id);
    if (kind === "board") return this.showView(boardView(this.ctx()), true);
    if (kind === "workflows") return this.showView(workflowsView(this.ctx()), true);
    if (kind === "run" && id) return this.showView(runViewer(this.ctx(), id), true);
    if (kind === "open" && id && this.info.canOpen) {
      // `fry gui <folder>`: a new session there.
      history.replaceState(null, "", "#/");
      return this.createSession(decodeURIComponent(id));
    }
    // Home: the terminal's own session, or the newest one, or a welcome.
    if (this.info.fixed) {
      location.hash = `#/s/${this.info.fixed}`;
      return;
    }
    const recent = this.sessions[0];
    this.showView(this.welcome(recent));
  }

  private welcome(recent: SessionRow | undefined): HTMLElement {
    const start = h("button", { type: "button", class: "primary big", text: "Start a session" });
    start.addEventListener("click", () => this.newSession());
    const resume = recent ? h("button", { type: "button", class: "big", text: `Continue “${recent.title ?? "Untitled"}”` }) : null;
    resume?.addEventListener("click", () => (location.hash = `#/s/${recent!.id}`));
    return h("section", { class: "welcome" }, h("h1", { text: "Fry" }), h("p", { class: "muted", text: "The same sessions as the terminal: start one here, or continue one from the list." }), h("div", { class: "row" }, start, resume), h("p", { class: "muted small", text: "Ctrl+K opens the command palette." }));
  }

  /**
   * Show a view in place of the chat. The board, workflows and run views keep the last session
   * open behind them (they work on its folder); the welcome page closes it.
   */
  private showView(el: HTMLElement, keepChat = false): void {
    if (!keepChat && this.chat) {
      this.chat.dispose();
      this.chat = undefined;
      // The list's "open" dots change once the server has closed it.
      setTimeout(() => void this.refreshSessions(), 400);
    }
    this.chatShown = false;
    clear(this.sideSlot);
    this.main.replaceChildren(el);
    document.title = "Fry";
    this.drawList();
  }

  private ctx() {
    return {
      info: this.info,
      session: () => this.chat?.id,
      openSession: (id: string) => (location.hash = `#/s/${id}`),
      openRun: (id: string) => (location.hash = `#/run/${id}`),
      chat: () => this.chat,
    };
  }

  private async openChat(id: string): Promise<void> {
    if (this.chat?.id === id) {
      if (!this.chatShown) {
        this.main.replaceChildren(this.chat.el);
        this.sideSlot.replaceChildren(this.chat.side);
        this.chatShown = true;
        this.chat.rerenderAll();
        this.chat.focus();
        this.drawList();
      }
      return;
    }
    let opened: { sessionId: string; writable: boolean };
    try {
      opened = await api.post<{ sessionId: string; writable: boolean }>(`sessions/${encodeURIComponent(id)}/open`);
    } catch (error) {
      toast("warning", (error as Error).message);
      if (!this.chat) this.showView(this.welcome(this.sessions[0]));
      return;
    }
    this.chat?.dispose();
    const chat = new ChatView(this.chatHost(), opened.sessionId);
    this.chat = chat;
    this.main.replaceChildren(chat.el);
    this.sideSlot.replaceChildren(chat.side);
    this.chatShown = true;
    await chat.start();
    chat.focus();
    this.drawList();
    void this.refreshSessions();
  }

  private chatHost() {
    return {
      info: this.info,
      get showThinking() {
        return app.showThinking;
      },
      toggleThinking: () => this.toggleThinking(),
      handleResult: (r: CommandResult, chat: ChatView) => this.handleResult(r, chat),
      openModelPicker: (chat: ChatView) => void this.pickModel(chat),
      openSession: (id: string) => (location.hash = `#/s/${id}`),
      openRun: (id: string) => (location.hash = `#/run/${id}`),
      switched: (to: string) => {
        history.replaceState(null, "", `#/s/${to}`);
        void this.refreshSessions();
      },
      sessionsChanged: () => {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = setTimeout(() => void this.refreshSessions(), 1500);
      },
      setTitle: (text: string) => {
        if (this.chatShown) document.title = text;
        if (text.startsWith("● ") && document.hidden && "Notification" in window && Notification.permission === "granted" && !this.notified) {
          this.notified = true;
          new Notification("Fry needs your permission", { body: text.slice(2).replace(/ · Fry$/, ""), tag: "fry-approval" });
        }
        if (!text.startsWith("● ")) this.notified = false;
      },
    };
  }

  private notified = false;
  /** False while a view covers the open chat. */
  private chatShown = false;

  private toggleThinking(): void {
    this.showThinking = !this.showThinking;
    localStorage.setItem("fry.thinking", this.showThinking ? "1" : "0");
    this.chat?.rerenderAll();
    toast("info", this.showThinking ? "Thinking is shown." : "Thinking is folded.", 2000);
  }

  handleResult(r: CommandResult, chat: ChatView): void {
    if (r.toggle === "thinking") this.toggleThinking();
    if (r.run) location.hash = `#/run/${r.run.id}`;
    switch (r.open) {
      case "new":
        return this.newSession();
      case "sessions":
        return void this.pickSession();
      case "model":
        return void this.pickModel(chat);
      case "theme":
        return this.pickTheme();
      case "keys":
        return report("Keys", KEYS_TEXT);
      case "workflows":
        location.hash = "#/workflows";
        return;
      case "board":
        location.hash = "#/board";
        return;
      case "rewind":
        return void this.pickRewind(chat);
      case "memory":
        return void memorySheet(chat.id);
      case "gateway":
        return void gatewaySheet(chat.id, this.info.local);
      case "close":
        this.showView(this.welcome(this.sessions[0]));
        location.hash = "#/";
        return;
      default:
        break;
    }
    if (r.text) {
      // Long reports read better in a sheet than in a toast.
      if (r.text.length > 160 || r.text.includes("\n")) report(firstWords(r.text), r.text);
      else toast(r.level ?? "info", r.text);
    }
  }

  // ── pickers ───────────────────────────────────────────────────

  newSession(): void {
    if (!this.info.canOpen) return toast("info", "This window drives the terminal's session only.");
    void this.pickFolder(this.info.defaultCwd);
  }

  private async pickFolder(path: string): Promise<void> {
    let r: { path: string; parent?: string; folders: string[] };
    try {
      r = await api.get(`folders?path=${encodeURIComponent(path)}`);
    } catch (error) {
      return toast("warning", (error as Error).message);
    }
    const items: PickItem[] = [{ value: `use:${r.path}`, label: `Start here: ${shortPath(r.path, this.info.home)}`, detail: "new session in this folder", group: "This folder" }];
    if (r.parent) items.push({ value: `go:${r.parent}`, label: "..", detail: shortPath(r.parent, this.info.home), group: "Folders" });
    for (const f of r.folders) items.push({ value: `go:${r.path}/${f}`, label: `${f}/`, group: "Folders" });
    for (const s of this.sessions.slice(0, 20)) if (!items.some((i) => i.value === `use:${s.cwd}`)) items.push({ value: `use:${s.cwd}`, label: shortPath(s.cwd, this.info.home), detail: "used recently", group: "Recent folders" });
    picker({
      title: "New session in…",
      placeholder: "Filter folders",
      items,
      onPick: (item) => {
        if (item.value.startsWith("go:")) {
          void this.pickFolder(item.value.slice(3));
          return false;
        }
        void this.createSession(item.value.slice(4));
      },
    });
  }

  private async createSession(cwd: string): Promise<void> {
    try {
      const r = await api.post<{ sessionId: string }>("sessions", { cwd });
      location.hash = `#/s/${r.sessionId}`;
      void this.refreshSessions();
    } catch (error) {
      toast("warning", (error as Error).message);
    }
  }

  private async pickSession(): Promise<void> {
    await this.refreshSessions();
    picker({
      title: "Open a session",
      items: this.sessions.map((s) => ({ value: s.id, label: s.title ?? "Untitled", detail: `${shortPath(s.cwd, this.info.home)} · ${ago(s.updatedAt)} · ${s.model}`, ...(s.elsewhere ? { badge: "open elsewhere" } : s.live ? { badge: "open" } : {}) })),
      onPick: (item) => {
        location.hash = `#/s/${item.value}`;
      },
    });
  }

  async pickModel(chat: ChatView): Promise<void> {
    type Models = {
      current: string;
      currentAgent?: string;
      canSaveKey: boolean;
      providers: { id: string; ready: boolean; needs?: { kind: string; text: string; agent?: string }; models: { ref: string; name: string; contextWindow: number }[] }[];
      agents: { id: string; ref: string; name: string; status: string; description?: string; install?: string }[];
    };
    let m: Models;
    try {
      m = await api.get<Models>(`sessions/${chat.id}/models`);
    } catch (error) {
      return toast("warning", (error as Error).message);
    }
    const items: PickItem[] = [];
    for (const a of m.agents.filter((x) => x.status === "ready")) items.push({ value: `agent:${a.id}`, label: a.ref, detail: `${a.name}${a.description ? ` — ${a.description}` : ""}`, group: "Agents", ...(m.currentAgent === a.id ? { badge: "current" } : {}) });
    for (const p of m.providers.filter((x) => x.ready)) for (const model of p.models) items.push({ value: `model:${model.ref}`, label: model.ref, detail: `${model.name} · ${Math.round(model.contextWindow / 1000)}k context`, group: p.id, ...(model.ref === m.current ? { badge: "current" } : {}) });
    for (const p of m.providers.filter((x) => !x.ready)) items.push({ value: p.needs?.kind === "key" && m.canSaveKey && this.info.local ? `key:${p.id}` : `how:${p.id}`, label: p.id, detail: `${p.models.length} models · ${p.needs?.text ?? "not set up"}${p.needs?.kind === "key" && m.canSaveKey && this.info.local ? " · Enter to add a key" : ""}`, group: "Not set up" });
    for (const a of m.agents.filter((x) => x.status !== "ready")) items.push({ value: `install:${a.id}`, label: a.ref, detail: `not installed · ${a.install ?? ""}`, group: "Not set up" });
    picker({
      title: "Model",
      items,
      selected: m.currentAgent ? `agent:${m.currentAgent}` : `model:${m.current}`,
      onPick: async (item) => {
        const [kind, rest] = [item.value.slice(0, item.value.indexOf(":")), item.value.slice(item.value.indexOf(":") + 1)];
        if (kind === "model") return void chat.settings({ model: rest });
        if (kind === "agent") return void this.pickAgentModel(chat, rest);
        if (kind === "key") return void this.askKey(chat, rest);
        const p = m.providers.find((x) => x.id === rest);
        const a = m.agents.find((x) => x.id === rest);
        report(`Setting up ${rest}`, a ? `${a.name} is not installed.\n\nInstall it in a terminal:\n  ${a.install ?? ""}\n\nThen sign in by running it once in a terminal. It shows up here as soon as it is installed.` : `${p?.needs?.text ?? ""}\n\nIn a terminal: fry auth set ${rest}`);
      },
    });
  }

  private async pickAgentModel(chat: ChatView, agentId: string): Promise<void> {
    let models: { id: string; name?: string; description?: string }[] = [];
    try {
      models = await api.get(`sessions/${chat.id}/agent-models/${encodeURIComponent(agentId)}`);
    } catch {
      models = [];
    }
    if (models.length === 0) return void chat.settings({ model: `agent/${agentId}` });
    picker({
      title: `agent/${agentId}: which model?`,
      items: [{ value: `agent/${agentId}`, label: "The agent's default", group: agentId }, ...models.map((x) => ({ value: `agent/${agentId}/${x.id}`, label: x.name ?? x.id, ...(x.description ? { detail: x.description } : {}), group: agentId }))],
      onPick: (item) => void chat.settings({ model: item.value }),
    });
  }

  private askKey(chat: ChatView, provider: string): void {
    const input = h("input", { type: "password", class: "key-input", placeholder: `${provider} API key`, autocomplete: "off", spellcheck: "false" });
    const save = h("button", { type: "button", class: "primary", text: "Save" });
    const s = sheet(`Add a ${provider} key`, h("div", { class: "form" }, h("p", { text: "The key is saved in Fry's auth file on this computer and is never shown again. It works at once." }), input, h("div", { class: "row" }, save)));
    const go = async () => {
      const key = input.value.trim();
      if (!key) return;
      try {
        const r = await api.post<CommandResult>(`sessions/${chat.id}/key`, { provider, key });
        input.value = "";
        s.close();
        toast("success", r.text ?? "Saved.");
        void this.pickModel(chat);
      } catch (error) {
        toast("warning", (error as Error).message);
      }
    };
    save.addEventListener("click", () => void go());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void go();
    });
    input.focus();
  }

  private pickTheme(): void {
    const current = localStorage.getItem("fry.theme") ?? this.info.theme ?? "system";
    picker({
      title: "Theme",
      items: THEMES.map((t) => ({ value: t.name, label: t.label, ...(t.name === current ? { badge: "current" } : {}) })),
      selected: current,
      onPreview: (item) => this.applyTheme(item?.value ?? localStorage.getItem("fry.theme") ?? this.info.theme ?? "system"),
      onPick: (item) => {
        localStorage.setItem("fry.theme", item.value);
        this.applyTheme(item.value);
        const chat = this.chat;
        // The TUI's themes have the same names; the choice is saved like /theme does.
        if (chat && item.value !== "system") void chat.command(`/theme ${item.value}`).catch(() => {});
      },
    });
  }

  applyTheme(name: string): void {
    const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const resolved = name === "system" ? (dark ? "fry" : "fry-light") : THEMES.some((t) => t.name === name) ? name : "fry";
    document.documentElement.dataset.theme = resolved;
  }

  private async pickRewind(chat: ChatView): Promise<void> {
    const points = await api.get<{ seq: number; ts: number; text: string; n: number }[]>(`sessions/${chat.id}/rewind-points`).catch(() => []);
    if (points.length === 0) return toast("info", "Nothing to rewind yet.");
    picker({
      title: "Rewind to before…",
      items: points
        .slice()
        .reverse()
        .map((p) => ({ value: String(p.seq), label: `${p.n}. ${p.text.replace(/\s+/g, " ").slice(0, 120)}`, detail: ago(p.ts) })),
      onPick: (item) => {
        const seq = Number(item.value);
        const what = h("div", { class: "form" });
        const s = sheet("Rewind", what);
        const go = async (files: boolean, conversation: boolean) => {
          s.close();
          try {
            const r = await api.post<CommandResult>(`sessions/${chat.id}/rewind`, { seq, files, conversation });
            if (r.text) toast(r.level ?? "info", r.text);
          } catch (error) {
            toast("warning", (error as Error).message);
          }
        };
        const both = h("button", { type: "button", class: "primary", text: "Files and conversation" });
        const files = h("button", { type: "button", text: "Files only" });
        const conv = h("button", { type: "button", text: "Conversation only" });
        both.addEventListener("click", () => void go(true, true));
        files.addEventListener("click", () => void go(true, false));
        conv.addEventListener("click", () => void go(false, true));
        what.append(h("p", { text: "Go back to before this message. /redo brings it back." }), h("blockquote", { text: item.label }), h("div", { class: "row" }, both, files, conv));
      },
    });
  }

  /** Ctrl+K: every command, session and view in one list. */
  private palette(): void {
    const chat = this.chat;
    const items: PickItem[] = [];
    if (this.info.canOpen) items.push({ value: "app:new", label: "New session", group: "Fry" });
    items.push({ value: "app:sessions", label: "Open a session", group: "Fry" }, { value: "app:board", label: "Task board", group: "Fry" }, { value: "app:workflows", label: "Workflows", group: "Fry" }, { value: "app:theme", label: "Theme", group: "Fry" }, { value: "app:thinking", label: this.showThinking ? "Fold thinking" : "Show thinking", group: "Fry" });
    const run = (commands: { name: string; description: string; kind: string }[]) => {
      for (const c of commands) items.push({ value: `cmd:${c.name}`, label: `/${c.name}`, detail: c.description, group: c.kind === "builtin" ? "Commands" : c.kind === "skill" ? "Skills" : "Your commands" });
      for (const s of this.sessions.slice(0, 30)) items.push({ value: `s:${s.id}`, label: s.title ?? "Untitled", detail: shortPath(s.cwd, this.info.home), group: "Sessions" });
      picker({
        title: "Command palette",
        placeholder: "Type a command, a session or a view",
        items,
        onPick: (item) => {
          const [kind, rest] = [item.value.slice(0, item.value.indexOf(":")), item.value.slice(item.value.indexOf(":") + 1)];
          if (kind === "s") location.hash = `#/s/${rest}`;
          else if (kind === "cmd" && chat) {
            const needsArgs = ["remember", "goal", "budget", "compact"].includes(rest);
            if (needsArgs) {
              setTimeout(() => {
                chat.focus();
                const input = chat.el.querySelector<HTMLTextAreaElement>(".composer-input");
                if (input) {
                  input.value = `/${rest} `;
                  input.dispatchEvent(new Event("input"));
                }
              });
            } else void chat.command(`/${rest}`).catch((e: Error) => toast("warning", e.message));
          } else if (rest === "new") this.newSession();
          else if (rest === "sessions") void this.pickSession();
          else if (rest === "board") location.hash = "#/board";
          else if (rest === "workflows") location.hash = "#/workflows";
          else if (rest === "theme") setTimeout(() => this.pickTheme());
          else if (rest === "thinking") this.toggleThinking();
        },
      });
    };
    if (chat) void api.get<{ name: string; description: string; kind: string }[]>(`sessions/${chat.id}/commands`).then(run, () => run([]));
    else run([]);
  }

  private onKey(e: KeyboardEvent): void {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (!closeLayer()) this.palette();
      return;
    }
    if (e.key === "Escape" && closeLayer()) {
      e.preventDefault();
      return;
    }
    if (e.key === "Escape" && (document.body.classList.contains("show-sidebar") || document.body.classList.contains("show-side"))) {
      document.body.classList.remove("show-sidebar", "show-side");
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "t") {
      e.preventDefault();
      this.toggleThinking();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === "/") {
      e.preventDefault();
      this.chat?.focus();
      return;
    }
    if (layerOpen()) return;
    this.chat?.globalKey(e);
  }
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: "long" });
  return d.toLocaleDateString(undefined, { month: "long", day: "numeric" });
}

function firstWords(text: string): string {
  const line = text.split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || "Fry";
}

const KEYS_TEXT = [
  "Enter            send",
  "Shift+Enter      new line",
  "Esc              interrupt the reply; close a menu",
  "Shift+Tab        next permission mode",
  "Ctrl+K           command palette",
  "Ctrl+T           show or fold thinking",
  "Ctrl+/           focus the message box",
  "↑ / Ctrl+P       previous message (cursor at the start)",
  "↓ / Ctrl+N       next message",
  "/                commands, filtered as you type; Tab completes",
  "y a n f          answer the top approval (message box empty)",
  "",
  "!command runs a shell command yourself; @path attaches a file.",
].join("\n");

const app = new App();
void app.start();
