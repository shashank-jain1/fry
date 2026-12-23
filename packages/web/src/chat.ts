import type { LoggedEvent, PermissionRequest, QuestionAnswer, QuestionRequest, TransientEvent } from "@fry/core";
import { api, type CommandResult, openStream } from "./api.js";
import { type CardOptions, renderItem } from "./cards.js";
import { clear, diffView, h, icon, markdown, shortPath, terminal } from "./dom.js";
import { formatCost, formatTokens, type SessionState, TranscriptModel } from "./model.js";
import { closeLayer, layerOpen, menu, toast } from "./sheets.js";

/** What the chat view needs from the app around it. */
export interface ChatHost {
  info: { approvalDelayMs: number; modes: string[]; home: string; kind: string };
  showThinking: boolean;
  toggleThinking(): void;
  /** Act on a command's answer: show text, open a view. */
  handleResult(result: CommandResult, chat: ChatView): void;
  openModelPicker(chat: ChatView): void;
  openSession(id: string, opts?: { readOnly?: boolean }): void;
  openRun(id: string): void;
  /** The session's id changed (a handoff): update the address. */
  switched(to: string): void;
  sessionsChanged(): void;
  setTitle(text: string): void;
}

type Approval = PermissionRequest & { runId?: string; runName?: string };

const EFFORTS = ["off", "low", "medium", "high", "max"];

export class ChatView {
  readonly el: HTMLElement;
  readonly side: HTMLElement;
  readonly model = new TranscriptModel();
  state: SessionState | undefined;
  private sessionId: string;
  private closeStream: (() => void) | undefined;
  private readonly transcript = h("div", { class: "transcript", role: "log", "aria-live": "polite" });
  private readonly scroller = h("div", { class: "scroller" });
  private readonly header = h("header", { class: "chat-head" });
  private readonly banner = h("div", { class: "banner hidden" });
  private readonly approvalsEl = h("div", { class: "approvals" });
  /** Its own element: approvals are drawn anew each time, and a half-typed answer must not be. */
  private readonly questionsEl = h("div", { class: "approvals" });
  private readonly queuedEl = h("div", { class: "queued" });
  private readonly input = h("textarea", { class: "composer-input", rows: 1, placeholder: "Message Fry…  (/ for commands, ! to run a command, @ to attach a file)", "aria-label": "Message", spellcheck: "true" });
  private readonly sendButton = h("button", { class: "send", type: "button", title: "Send (Enter)" }, icon("send"));
  private readonly status = h("div", { class: "status-bar" });
  private readonly suggest = h("div", { class: "suggest hidden", role: "listbox" });
  private readonly working = h("div", { class: "working hidden" });
  private readonly elements = new Map<string, HTMLElement>();
  private renderQueued = false;
  private stick = true;
  private connected = false;
  private approvalShownAt = new Map<string, number>();
  private history: string[] = [];
  private historyAt = -1;
  private commands: { name: string; description: string; argumentHint?: string; kind: string }[] = [];
  private suggestIndex = 0;
  private disposed = false;
  private feedbackFor: string | undefined;
  /** The approval whose command is being changed. */
  private commandFor: string | undefined;
  private asked: { id: string; el: HTMLElement; answers: QuestionAnswer[]; ticked: Set<number> } | undefined;

  constructor(
    private readonly host: ChatHost,
    sessionId: string,
  ) {
    this.sessionId = sessionId;
    this.side = h("aside", { class: "side-panel", "aria-label": "Session details" });
    this.scroller.appendChild(this.transcript);
    this.scroller.addEventListener("scroll", () => {
      this.stick = this.scroller.scrollHeight - this.scroller.scrollTop - this.scroller.clientHeight < 80;
    });
    const composer = h("div", { class: "composer" }, this.suggest, h("div", { class: "composer-box" }, this.input, this.sendButton));
    this.el = h("section", { class: "chat" }, this.header, this.banner, this.scroller, this.working, this.queuedEl, this.approvalsEl, this.questionsEl, composer, this.status);
    this.sendButton.addEventListener("click", () => (this.state?.busy && !this.input.value.trim() ? this.interrupt() : this.send()));
    this.input.addEventListener("input", () => {
      this.autosize();
      this.updateSuggest();
    });
    this.input.addEventListener("keydown", (e) => this.onKey(e));
    try {
      this.history = JSON.parse(localStorage.getItem("fry.history") ?? "[]") as string[];
    } catch {
      this.history = [];
    }
  }

  get id(): string {
    return this.sessionId;
  }

  async start(): Promise<void> {
    this.model.reset(this.sessionId);
    this.connect(0);
    void api
      .get<typeof this.commands>(`sessions/${this.sessionId}/commands`)
      .then((c) => (this.commands = c))
      .catch(() => {});
  }

  private connect(after: number): void {
    this.closeStream?.();
    this.closeStream = openStream(
      this.sessionId,
      after,
      {
        logged: (data) => {
          this.model.applyLogged(data as LoggedEvent);
          this.schedule();
        },
        live: (data) => {
          const e = data as TransientEvent;
          this.model.applyLive(e);
          if (e.type === "permission.requested") this.approvalShownAt.set(e.request.callId, Date.now());
          if (e.type === "todo.updated" && this.state) this.state = { ...this.state, todos: e.todos };
          this.schedule();
        },
        delta: (data) => {
          const d = data as { kind: "text" | "thinking"; text: string };
          this.model.applyDelta(d.kind, d.text);
          this.schedule();
        },
        state: (data) => {
          const first = this.state === undefined;
          this.state = data as SessionState;
          this.model.applySnapshot(this.state);
          for (const a of this.allApprovals()) if (!this.approvalShownAt.has(a.callId)) this.approvalShownAt.set(a.callId, Date.now());
          if (first) this.stick = true;
          this.schedule();
        },
        notice: (data) => {
          const n = data as { level: "info" | "warning" | "error" | "success"; text: string };
          toast(n.level, n.text);
        },
        run: () => this.schedule(),
        switched: (data) => {
          const { to } = data as { to: string };
          this.sessionId = to;
          this.state = undefined;
          this.model.reset(to);
          this.elements.clear();
          clear(this.transcript);
          this.host.switched(to);
          this.connect(0);
        },
        closed: () => {
          this.connected = false;
          this.closeStream?.();
          this.showBanner("This session was closed on the server.", "Open it again", () => this.host.openSession(this.sessionId));
        },
      },
      (open) => {
        this.connected = open;
        this.schedule();
      },
    );
  }

  dispose(): void {
    this.disposed = true;
    this.closeStream?.();
    void api.post(`sessions/${this.sessionId}/close`).catch(() => {});
  }

  focus(): void {
    this.input.focus();
  }

  private cardOptions(): CardOptions {
    return {
      showThinking: this.host.showThinking,
      openSession: (id) => this.host.openSession(id, { readOnly: true }),
      openRun: (id) => this.host.openRun(id),
    };
  }

  /** Redraw on the next frame; several events in one frame draw once. */
  schedule(): void {
    if (this.renderQueued || this.disposed) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  rerenderAll(): void {
    this.elements.clear();
    clear(this.transcript);
    this.render(true);
  }

  private render(all = false): void {
    const changes = this.model.takeChanges();
    const opts = this.cardOptions();
    if (all || changes.has("*")) {
      const keep = new Map(this.elements);
      this.elements.clear();
      clear(this.transcript);
      for (const item of this.model.items) {
        if (item.hiddenBy !== undefined) continue;
        const el = keep.has(item.key) && !changes.has(item.key) && !all ? keep.get(item.key)! : renderItem(item, opts);
        this.elements.set(item.key, el);
        this.transcript.appendChild(el);
      }
    } else {
      for (const key of changes) {
        const item = this.model.get(key);
        if (!item) continue;
        const old = this.elements.get(key);
        if (item.hiddenBy !== undefined) {
          old?.remove();
          this.elements.delete(key);
          continue;
        }
        const el = renderItem(item, opts);
        if (old) old.replaceWith(el);
        else this.transcript.appendChild(el);
        this.elements.set(key, el);
      }
    }
    this.renderHeader();
    this.renderApprovals();
    this.renderQuestions();
    this.renderQueuedList();
    this.renderStatus();
    this.renderSide();
    this.renderWorking();
    if (this.stick) this.scroller.scrollTop = this.scroller.scrollHeight;
  }

  private renderHeader(): void {
    const s = this.state;
    clear(this.header);
    const title = s?.title ?? "New session";
    const panel = h("button", { type: "button", class: "icon-button not-narrow", title: "Show or hide the details panel" }, icon("panel"));
    panel.addEventListener("click", toggleSidePanel);
    this.header.append(h("div", { class: "head-title" }, h("h1", { text: title, title }), h("span", { class: "cwd", text: s ? shortPath(s.cwd, this.host.info.home) : "", title: s?.cwd ?? "" }), panel));
    this.host.setTitle(`${this.allApprovals().length > 0 ? "● " : ""}${title} · Fry`);
    if (s && !s.writable) {
      this.showBanner(s.holder ? `Open in another Fry (pid ${s.holder.pid}${s.holder.host ? ` on ${s.holder.host}` : ""}). Watching only.` : "The other Fry has let go of this session.", s.holder ? undefined : "Take over", s.holder ? undefined : () => void this.takeOver());
    } else if (this.banner.dataset.kind === "follower") this.hideBanner();
    const readOnly = !!s && !s.writable;
    if (this.input.disabled !== readOnly) {
      this.input.disabled = readOnly;
      this.input.placeholder = readOnly ? "Watching only: the session is open in another Fry." : "Message Fry…  (/ for commands, ! to run a command, @ to attach a file)";
    }
  }

  private async takeOver(): Promise<void> {
    try {
      const r = await api.post<{ sessionId: string; writable: boolean }>(`sessions/${this.sessionId}/open`, { takeover: true });
      if (r.writable) {
        this.hideBanner();
        this.state = undefined;
        this.model.reset(this.sessionId);
        this.rerenderAll();
        this.connect(0);
      }
    } catch (error) {
      toast("warning", (error as Error).message);
    }
  }

  private showBanner(text: string, action?: string, onAction?: () => void): void {
    clear(this.banner);
    this.banner.dataset.kind = "follower";
    this.banner.classList.remove("hidden");
    this.banner.append(h("span", { text }));
    if (action && onAction) this.banner.append(h("button", { type: "button", class: "small", text: action, onclick: onAction }));
  }

  private hideBanner(): void {
    this.banner.classList.add("hidden");
    delete this.banner.dataset.kind;
  }

  private allApprovals(): Approval[] {
    return [...(this.state?.approvals ?? []), ...(this.state?.runApprovals ?? [])];
  }

  private renderApprovals(): void {
    clear(this.approvalsEl);
    const list = this.allApprovals();
    if (list.length === 0) return;
    const req = list[0]!;
    const shown = this.approvalShownAt.get(req.callId) ?? Date.now();
    const wait = Math.max(0, this.host.info.approvalDelayMs - (Date.now() - shown));
    const button = (label: string, key: string, cls: string, act: () => void) => {
      const b = h("button", { type: "button", class: cls, title: `${label} (${key})` }, h("span", { text: label }), h("kbd", { text: key }));
      b.addEventListener("click", act);
      if (wait > 0) {
        b.disabled = true;
        setTimeout(() => (b.disabled = false), wait);
      }
      return b;
    };
    const card = h("div", { class: "approval", role: "alertdialog", "aria-label": "Fry asks for permission" });
    const who = req.runName ? `The run “${req.runName}” asks to:` : req.agent ? `${req.agent.id} asks to:` : "Fry asks to:";
    card.append(h("div", { class: "approval-head" }, icon("lock"), h("span", { text: who }), list.length > 1 ? h("span", { class: "count", text: `1 of ${list.length}` }) : null));
    card.append(h("div", { class: "approval-title" }, h("span", { class: "tool-name", text: req.tool }), h("code", { text: req.title })));
    if (req.detail) {
      const looksDiff = /^[-+ @]/m.test(req.detail) && /^\+/m.test(req.detail);
      card.append(looksDiff ? diffFromText(req.detail) : h("pre", { class: "approval-detail", text: req.detail }));
    }
    if (req.review) card.append(h("div", { class: "approval-review", text: `Guardian: ${req.review}` }));
    if (this.feedbackFor === req.callId) {
      const fb = h("input", { type: "text", class: "feedback", placeholder: "Tell Fry what to do instead, then Enter" });
      fb.addEventListener("keydown", (e) => {
        if (e.key === "Enter") void this.respond(req, "deny", fb.value.trim());
        if (e.key === "Escape") {
          this.feedbackFor = undefined;
          this.schedule();
        }
      });
      card.append(fb);
      requestAnimationFrame(() => fb.focus());
    }
    const buttons = h("div", { class: "approval-buttons" });
    if (req.agent) {
      for (const o of req.agent.options) {
        const decision = o.kind === "allow_once" ? "allow-once" : o.kind === "allow_always" ? "allow-session" : "deny";
        buttons.append(button(o.name, o.kind === "allow_once" ? "y" : o.kind === "allow_always" ? "a" : "n", o.kind.startsWith("allow") ? "primary" : "", () => void this.respond(req, decision)));
      }
    } else {
      buttons.append(button("Allow", "y", "primary", () => void this.respond(req, "allow-once")));
      if ((!req.runId || req.tool !== "workflow-gate") && !req.gate) buttons.append(button(`Allow for this session`, "a", "", () => void this.respond(req, "allow-session")));
      buttons.append(button("Deny", "n", "danger", () => void this.respond(req, "deny")));
      buttons.append(
        button("Deny and say why", "f", "", () => {
          this.feedbackFor = req.callId;
          this.schedule();
        }),
      );
    }
    if (!req.agent && !req.gate && req.tool === "bash" && !req.runId && req.title.startsWith("$ ")) {
      buttons.append(
        button("Change it", "e", "", () => {
          this.commandFor = this.commandFor === req.callId ? undefined : req.callId;
          this.schedule();
        }),
      );
    }
    if (req.undo) card.append(h("div", { class: "approval-review", text: req.undo }));
    if (this.commandFor === req.callId) {
      const edit = h("input", { type: "text", class: "feedback", "aria-label": "The command to run instead" });
      edit.value = req.title.slice(2).replace(/ {2}\(outside the sandbox\)$/, "");
      edit.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && edit.value.trim()) void this.respond(req, "allow-once", undefined, edit.value.trim());
        if (e.key === "Escape") {
          this.commandFor = undefined;
          this.schedule();
        }
      });
      card.append(edit);
      requestAnimationFrame(() => edit.focus());
    }
    if (req.gate) buttons.append(h("span", { class: "rule", text: `Fry always asks: ${req.gate}` }));
    else if (!req.agent && req.suggestedRule && !(req.runId && req.tool === "workflow-gate")) buttons.append(h("span", { class: "rule", text: `“Allow for this session” adds ${req.suggestedRule}` }));
    card.append(buttons);
    this.approvalsEl.append(card);
  }

  private async respond(req: Approval, decision: string, feedback?: string, command?: string): Promise<void> {
    const shown = this.approvalShownAt.get(req.callId) ?? 0;
    if (Date.now() - shown < this.host.info.approvalDelayMs) return;
    this.feedbackFor = undefined;
    try {
      await api.post(`sessions/${this.sessionId}/respond`, { callId: req.callId, decision, ...(feedback ? { feedback } : {}), ...(command ? { command } : {}) });
    } catch (error) {
      toast("warning", (error as Error).message);
    }
    this.input.focus();
  }

  private renderQueuedList(): void {
    clear(this.queuedEl);
    const s = this.state;
    const act = (text: string, title: string, run: () => Promise<unknown>) =>
      h("button", { type: "button", class: "small", title, text, onclick: () => void run().catch((e: Error) => toast("warning", e.message)) });
    for (const m of s?.waiting ?? []) {
      this.queuedEl.append(
        h("div", { class: "queued-item" }, h("span", { class: "label", text: m.steer ? "at the next step" : "after this" }), h("span", { class: "text", text: m.text }),
          act("Edit", "Take it back into the input", () => api.post<{ text: string }>(`sessions/${this.sessionId}/take-back`, { id: m.id }).then((r) => this.giveBack([r.text]))),
          act("Send now", "Read it at once; a running command goes on in the background", () => api.post(`sessions/${this.sessionId}/send-now`, { id: m.id })),
        ),
      );
    }
    for (const a of s?.assumptions ?? []) {
      const object = (text: string) => api.post(`sessions/${this.sessionId}/object`, { id: a.id, text });
      this.queuedEl.append(
        h("div", { class: "queued-item assumption" }, h("span", { class: "label", text: "assumed" }), h("span", { class: "text", text: a.assumed, title: a.question }),
          ...a.options.filter((o) => !a.assumed.toLowerCase().includes(o.toLowerCase())).map((o) => act(`${o} instead`, a.question, () => object(o)))),
      );
    }
  }

  /** Messages that were not sent come back to the input, ahead of what is typed there. */
  private giveBack(messages: readonly string[]): void {
    if (messages.length === 0) return;
    this.input.value = [...messages, ...(this.input.value.trim() ? [this.input.value] : [])].join("\n\n");
    this.autosize();
    this.input.focus();
    this.schedule();
  }

  /** The question on screen: kept until it is answered, so that typing in it survives a redraw. */
  private renderQuestions(): void {
    const request = this.state?.questions?.[0];
    if (!request) {
      this.asked?.el.remove();
      this.asked = undefined;
      return;
    }
    if (this.asked?.id !== request.id) {
      this.asked?.el.remove();
      this.asked = { id: request.id, el: h("div", { class: "approval question", role: "dialog", "aria-label": "Fry asks" }), answers: [], ticked: new Set() };
      this.drawQuestion(request);
    }
    if (!this.asked.el.isConnected) this.questionsEl.append(this.asked.el);
  }

  private drawQuestion(request: QuestionRequest): void {
    const asked = this.asked!;
    const at = asked.answers.length;
    const q = request.questions[at]!;
    asked.ticked.clear();
    const settle = (answer: QuestionAnswer) => {
      asked.answers.push(answer);
      if (asked.answers.length < request.questions.length) return this.drawQuestion(request);
      void api.post(`sessions/${this.sessionId}/answer`, { id: request.id, answers: asked.answers }).catch((e: Error) => toast("warning", e.message));
      this.input.focus();
    };
    const el = asked.el;
    clear(el);
    const who = request.from ? `The MCP server ${request.from} asks` : request.plan ? "Fry has a plan" : "Fry asks";
    el.append(h("div", { class: "approval-head" }, h("span", { text: who }), request.questions.length > 1 ? h("span", { class: "count", text: `${at + 1} of ${request.questions.length}` }) : null));
    if (request.plan) el.append(h("div", { class: "plan" }, markdown(request.plan)));
    el.append(h("div", { class: "question-text", text: q.question }));
    if (q.why) el.append(h("div", { class: "approval-review", text: q.why }));
    const own = h("input", { type: "text", class: "feedback", placeholder: request.plan ? "What should be different? Then Enter" : q.options.length > 0 ? "Or your own answer, then Enter" : "Your answer, then Enter" });
    own.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && own.value.trim()) settle({ ...(asked.ticked.size > 0 ? { choices: [...asked.ticked].sort() } : {}), text: own.value.trim() });
    });
    const options = h("div", { class: "question-options" });
    for (const [i, o] of q.options.entries()) {
      const b = h("button", { type: "button", class: i === 0 && !q.multiple ? "primary" : "" }, h("span", { text: o.label }), o.detail ? h("span", { class: "detail", text: o.detail }) : null);
      b.addEventListener("click", () => {
        if (!q.multiple) return settle({ choices: [i] });
        if (!asked.ticked.delete(i)) asked.ticked.add(i);
        b.classList.toggle("primary", asked.ticked.has(i));
        b.setAttribute("aria-pressed", String(asked.ticked.has(i)));
      });
      options.append(b);
    }
    if (q.multiple) options.append(h("button", { type: "button", class: "primary", text: "Send", onclick: () => settle({ choices: [...asked.ticked].sort() }) }));
    if (!request.plan) options.append(h("button", { type: "button", text: request.from ? "No answer" : "You decide", onclick: () => settle({}) }));
    el.append(options, own);
  }

  private renderWorking(): void {
    const s = this.state;
    const what = s?.working ? (s.working === "compacting" ? "Summarising older messages…" : "Handing off to a fresh session…") : s?.shellRunning ? "Running your command…" : s?.busy ? (this.allApprovals().length > 0 ? "Waiting for you" : "Working…") : s?.run ? `Workflow ${s.run.name} is running…` : "";
    this.working.classList.toggle("hidden", !what);
    clear(this.working);
    if (what) this.working.append(h("span", { class: "spinner" }), h("span", { text: what }), ...(s?.busy ? [h("span", { class: "hint", text: "Esc to interrupt" })] : []));
    this.sendButton.replaceChildren(icon(s?.busy && !this.input.value.trim() ? "stop" : "send"));
    this.sendButton.title = s?.busy && !this.input.value.trim() ? "Interrupt (Esc)" : "Send (Enter)";
  }

  private renderStatus(): void {
    const s = this.state;
    clear(this.status);
    if (!s) {
      this.status.append(h("span", { class: "muted", text: this.connected ? "Loading…" : "Connecting…" }));
      return;
    }
    const mode = h("button", { type: "button", class: `pill mode-${s.mode}`, title: "Permission mode (Shift+Tab)", text: s.mode, disabled: !s.writable });
    mode.addEventListener("click", () => menu(mode, this.host.info.modes.map((m) => ({ label: m, detail: MODE_HELP[m], checked: m === s.mode, onClick: () => void this.settings({ mode: m }) }))));
    const model = h("button", { type: "button", class: "pill", title: "Model", text: s.agentModel ? `${s.model} · ${s.agentModel}` : s.model, disabled: !s.writable });
    model.addEventListener("click", () => this.host.openModelPicker(this));
    this.status.append(mode, model);
    if (s.live) this.status.append(h("span", { class: "pill live", title: "Fry Live: /live pause, /live stop", text: `◉ ${s.live}` }));
    if (s.reasoning) {
      const effort = h("button", { type: "button", class: "pill", title: "Reasoning effort", text: s.effort ?? "default effort", disabled: !s.writable });
      effort.addEventListener("click", () => menu(effort, EFFORTS.map((e) => ({ label: e, checked: e === s.effort, onClick: () => void this.settings({ effort: e }) }))));
      this.status.append(effort);
    }
    const st = s.stats;
    if (s.contextWindow > 0) {
      const share = st.contextTokens / s.contextWindow;
      this.status.append(h("span", { class: `stat${share > 0.8 ? " warn" : ""}`, title: "Tokens in the context window", text: `${formatTokens(st.contextTokens)} ctx · ${Math.round(share * 100)}%` }));
    }
    if (st.cacheRead + st.input > 0) this.status.append(h("span", { class: "stat", title: "Share of prompt tokens served from cache", text: `cache ${Math.round(st.cacheHitRate * 100)}%` }));
    this.status.append(h("span", { class: "stat", title: "Cost so far", text: formatCost(st.cost) }));
    if (s.budget?.usd) this.status.append(h("span", { class: "stat", title: "Budget", text: `of ${formatCost(s.budget.usd)}` }));
    if (s.sandbox) this.status.append(h("span", { class: "stat ok", title: "Shell commands run in the sandbox", text: "sandboxed" }));
    if (!this.connected) this.status.append(h("span", { class: "stat warn", text: "reconnecting…" }));
  }

  private helperButton(id: string, what: "stop" | "take" | "go" | "drop" | "send"): HTMLElement {
    const [text, title] = {
      send: ["Message", "Tell it something"],
      stop: ["Stop", "Stop it; what it did is kept"],
      take: ["Bring in", "Bring its work into your folder as it is"],
      go: ["Go on", "Go on where it was"],
      drop: ["Drop", "Forget it, and what it kept"],
    }[what] as [string, string];
    const button = h("button", { type: "button", class: "small", title, text });
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      if (what !== "send") return void this.command(`/helpers ${what} ${id}`).catch((error: Error) => toast("warning", error.message));
      this.input.value = `/helpers send ${id} `;
      this.input.focus();
    });
    return button;
  }

  private renderSide(): void {
    clear(this.side);
    const s = this.state;
    const todos = s?.todos ?? [];
    const section = (title: string, body: Node) => h("section", null, h("h3", { text: title }), body);
    if (todos.length > 0) {
      const done = todos.filter((t) => t.status === "completed").length;
      this.side.append(
        section(
          `Tasks · ${done}/${todos.length}`,
          h(
            "ul",
            { class: "todos" },
            todos.map((t) => h("li", { class: t.status }, h("span", { class: "mark", text: t.status === "completed" ? "✓" : t.status === "in_progress" ? "◐" : "○" }), h("span", { text: t.status === "in_progress" && t.activeForm ? t.activeForm : t.content }))),
          ),
        ),
      );
    }
    const subs = this.model.subagents(s?.writable ? s.helpers : undefined);
    if (subs.length > 0) {
      this.side.append(
        section(
          "Helpers",
          h(
            "ul",
            { class: "tree" },
            subs.map((a) => {
              const li = h("li", { class: a.status }, h("span", { class: `dot ${a.status}` }), h("span", { class: "agent", text: a.agent }), h("span", { class: "desc", text: a.description }));
              if (a.childId) {
                li.classList.add("clickable");
                li.title = "Open its session";
                li.addEventListener("click", () => this.host.openSession(a.childId!, { readOnly: true }));
              }
              if (a.progress && (a.id || a.status === "running")) li.append(h("div", { class: "progress", title: a.progress, text: a.progress }));
              if (s?.writable && a.can?.length) li.append(h("div", { class: "acts" }, a.can.map((what) => this.helperButton(a.id!, what))));
              return li;
            }),
          ),
        ),
      );
    }
    if (s?.run) {
      const open = h("button", { type: "button", class: "link", text: `${s.run.name} is running · open` });
      open.addEventListener("click", () => this.host.openRun(s.run!.id));
      this.side.append(section("Workflow", open));
    }
    if (s) {
      const st = s.stats;
      const rows: [string, string][] = [
        ["Model", s.modelName || s.model],
        ["Turns", String(st.turns)],
        ["Context", s.contextWindow ? `${formatTokens(st.contextTokens)} of ${formatTokens(s.contextWindow)}` : "—"],
        ["Cache hits", `${Math.round(st.cacheHitRate * 100)}%`],
        ["Input", `${formatTokens(st.input)} new · ${formatTokens(st.cacheRead)} cached`],
        ["Output", formatTokens(st.output)],
        ["Cost", formatCost(st.cost)],
      ];
      if (s.allowed.length > 0) rows.push(["Allowed", s.allowed.join(", ")]);
      this.side.append(section("Session", h("dl", { class: "facts" }, rows.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: v })]))));
    }
  }

  // ── input ──────────────────────────────────────────────────────

  private autosize(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, window.innerHeight * 0.4)}px`;
    this.renderWorking();
  }

  private onKey(e: KeyboardEvent): void {
    if (!this.suggest.classList.contains("hidden")) {
      const items = this.suggestItems();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        this.suggestIndex = (this.suggestIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length);
        this.renderSuggest(items);
        return;
      }
      if ((e.key === "Tab" || e.key === "Enter") && items[this.suggestIndex]) {
        const c = items[this.suggestIndex]!;
        const complete = `/${c.name} `;
        if (e.key === "Tab" || this.input.value.trim() !== `/${c.name}`) {
          e.preventDefault();
          this.input.value = complete;
          this.updateSuggest();
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        this.suggest.classList.add("hidden");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
      e.preventDefault();
      this.send();
      return;
    }
    if (e.key === "Escape") {
      if (this.state?.busy || this.state?.shellRunning) {
        e.preventDefault();
        this.interrupt();
      }
      return;
    }
    const atStart = this.input.selectionStart === 0 && this.input.selectionEnd === 0;
    const atEnd = this.input.selectionStart === this.input.value.length;
    if ((e.key === "ArrowUp" && atStart) || (e.ctrlKey && e.key === "p")) {
      if (this.history.length === 0) return;
      e.preventDefault();
      this.historyAt = this.historyAt < 0 ? this.history.length - 1 : Math.max(0, this.historyAt - 1);
      this.input.value = this.history[this.historyAt] ?? "";
      this.autosize();
    } else if ((e.key === "ArrowDown" && atEnd && this.historyAt >= 0) || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      this.historyAt = this.historyAt + 1;
      if (this.historyAt >= this.history.length) {
        this.historyAt = -1;
        this.input.value = "";
      } else this.input.value = this.history[this.historyAt] ?? "";
      this.autosize();
    }
  }

  /** Keys that work anywhere in the chat (the app passes them on). Returns true if handled. */
  globalKey(e: KeyboardEvent): boolean {
    if (e.key === "Tab" && e.shiftKey && this.state?.writable) {
      e.preventDefault();
      const modes = this.host.info.modes;
      const next = modes[(modes.indexOf(this.state.mode) + 1) % modes.length]!;
      void this.settings({ mode: next });
      return true;
    }
    const typing = document.activeElement === this.input && this.input.value !== "";
    const inField = document.activeElement instanceof HTMLInputElement || (document.activeElement instanceof HTMLTextAreaElement && document.activeElement !== this.input);
    const req = this.allApprovals()[0];
    if (req && !typing && !inField && !e.ctrlKey && !e.metaKey && !e.altKey && this.feedbackFor === undefined) {
      const k = e.key.toLowerCase();
      const option = (kind: string) => req.agent?.options.find((o) => o.kind === kind);
      if (k === "y") void this.respond(req, "allow-once");
      else if (k === "a" && !req.gate && (!req.agent || option("allow_always"))) void this.respond(req, "allow-session");
      else if (k === "n") void this.respond(req, "deny");
      else if (k === "f" && !req.agent) {
        this.feedbackFor = req.callId;
        this.schedule();
      } else return false;
      e.preventDefault();
      return true;
    }
    if (e.key === "Escape" && !layerOpen() && (this.state?.busy || this.state?.shellRunning)) {
      this.interrupt();
      return true;
    }
    return false;
  }

  private suggestItems() {
    const v = this.input.value;
    if (!v.startsWith("/") || v.includes(" ") || v.includes("\n")) return [];
    const q = v.slice(1).toLowerCase();
    return this.commands.filter((c) => c.name.toLowerCase().startsWith(q)).slice(0, 12);
  }

  private updateSuggest(): void {
    const items = this.suggestItems();
    this.suggestIndex = 0;
    this.renderSuggest(items);
  }

  private renderSuggest(items: ReturnType<ChatView["suggestItems"]>): void {
    clear(this.suggest);
    this.suggest.classList.toggle("hidden", items.length === 0);
    items.forEach((c, i) => {
      const row = h("div", { class: `suggest-item${i === this.suggestIndex ? " active" : ""}`, role: "option" }, h("span", { class: "name", text: `/${c.name}` }), c.argumentHint ? h("span", { class: "hint", text: c.argumentHint }) : null, h("span", { class: "desc", text: `${c.kind === "skill" ? "skill · " : ""}${c.description}` }));
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.input.value = `/${c.name} `;
        this.updateSuggest();
        this.input.focus();
      });
      this.suggest.append(row);
    });
  }

  send(textArg?: string): void {
    const text = (textArg ?? this.input.value).trim();
    if (!text || (this.state && !this.state.writable)) return;
    if (textArg === undefined) {
      this.input.value = "";
      this.autosize();
      this.suggest.classList.add("hidden");
      if (this.history.at(-1) !== text) this.history.push(text);
      this.history = this.history.slice(-200);
      this.historyAt = -1;
      try {
        localStorage.setItem("fry.history", JSON.stringify(this.history));
      } catch {
        // Storage may be full or blocked; history is a convenience.
      }
    }
    this.stick = true;
    void api
      .post<CommandResult>(`sessions/${this.sessionId}/prompt`, { text })
      .then((r) => this.host.handleResult(r, this))
      .catch((error: Error) => toast("warning", error.message));
    this.host.sessionsChanged();
  }

  /** Run a command line and act on its answer. */
  async command(line: string): Promise<CommandResult> {
    const r = await api.post<CommandResult>(`sessions/${this.sessionId}/command`, { line });
    this.host.handleResult(r, this);
    return r;
  }

  interrupt(): void {
    void api
      .post<{ returned?: string[] }>(`sessions/${this.sessionId}/abort`)
      .then((r) => this.giveBack(r.returned ?? []))
      .catch(() => {});
  }

  async settings(body: Record<string, string>): Promise<void> {
    try {
      const r = await api.post<CommandResult>(`sessions/${this.sessionId}/settings`, body);
      if (r.text) toast(r.level ?? "info", r.text);
    } catch (error) {
      toast("warning", (error as Error).message);
    }
    closeLayer();
  }
}

/** The details panel: hidden or shown beside the chat when there is room, over it when not. */
export function toggleSidePanel(): void {
  const narrow = window.matchMedia("(max-width: 1100px)").matches;
  document.body.classList.remove("show-sidebar");
  document.body.classList.toggle(narrow ? "show-side" : "hide-side");
}

const MODE_HELP: Record<string, string> = {
  ask: "asks before edits and commands",
  "auto-edit": "edits freely, asks before commands",
  auto: "a guardian model decides what to ask you",
  full: "never asks (hard limits still apply)",
  plan: "reads and plans, changes nothing",
};

/** An approval's detail that is a unified diff, drawn as one. */
function diffFromText(text: string): HTMLElement {
  const lines = text.split("\n").filter((l) => !l.startsWith("---") && !l.startsWith("+++") && !l.startsWith("@@"));
  if (lines.length === 0) return terminal(text);
  return diffView({ hunks: [lines.map((l) => ({ kind: l.startsWith("+") ? ("add" as const) : l.startsWith("-") ? ("del" as const) : ("context" as const), text: l.slice(1) }))] }, 60);
}
