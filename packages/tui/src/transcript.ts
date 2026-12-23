import { type EventOf, helperEndLine, isNewsLine, type LoggedEvent, returnedLine, type ToolCallPart } from "@fry/core";
import { type Component, Container } from "@earendil-works/pi-tui";
import { AssistantMessageView, hookFeedback, ModeNoticeView, NoticeView, ShellView, TurnFooterView, turnSummary, UserMessageView, WorkLineView } from "./components.js";
import { modelLabel, prettyModel } from "./format.js";
import type { Theme } from "./theme.js";
import { AgentToolCardView, type AgentToolState } from "./agent-tools.js";
import { ToolCardView } from "./tools.js";

export interface TranscriptOptions {
  showThinking: () => boolean;
}

/**
 * Turns session events into transcript views. Replay feeds it logged events only; the live
 * app feeds it the same logged events plus the transient ones (streaming deltas, tool
 * progress) as they happen. Because both go through the same code, a finished live session
 * draws exactly what its replay draws.
 *
 * Order: each assistant reply is followed by one card per tool call it made, in the order the
 * model made them; a card is finished by the matching `tool.result`.
 */
export class TranscriptBuilder {
  /** Every logged event seen so far, for turn summaries. */
  readonly events: LoggedEvent[] = [];
  private readonly cards = new Map<string, ToolCardView>();
  private step?: { view: AssistantMessageView; cards: ToolCardView[] };
  private model?: string;
  private liveShell?: ToolCardView;
  private readonly agentCards = new Map<string, AgentToolCardView>();

  constructor(
    private readonly theme: Theme,
    private readonly container: Container,
    private readonly options: TranscriptOptions,
  ) {}

  /** Add a logged event. */
  logged(event: LoggedEvent): void {
    this.events.push(event);
    const t = this.theme;
    switch (event.type) {
      case "session.started":
        this.model = event.model;
        break;
      case "model.changed":
        if (this.model !== undefined && this.model !== event.model) {
          this.add(new NoticeView(t, "info", `Now using ${describeModel(event.model)}${event.compacted ? " · compacted first" : ""}`));
        }
        this.model = event.model;
        break;
      case "model.fallback":
        this.add(new NoticeView(t, "warning", `${modelLabel(event.from)} failed (${event.reason}); using ${modelLabel(event.to)} for this turn`));
        break;
      case "auth.rotated":
        this.add(new NoticeView(t, "warning", `${event.reason} on ${event.provider} key "${event.from}"; switched to key "${event.to}"`));
        break;
      case "agent.tool":
        this.agentTool(event);
        break;
      case "worktree.created":
        this.add(new NoticeView(t, "info", `Task ${event.task}: worktree on branch ${event.branch}`));
        break;
      case "worktree.removed":
        break;
      case "task.verified": {
        const failed = event.checks.filter((c) => !c.ok).map((c) => c.name);
        const review = event.review ? ` · review ${event.review.verdict} (${modelLabel(event.review.model)})` : "";
        const detail = event.passed ? `${event.checks.length} check${event.checks.length === 1 ? "" : "s"} passed` : `failed: ${failed.join(", ") || "review"}`;
        this.add(new NoticeView(t, event.passed ? "success" : "error", `Task ${event.task} ${event.passed ? "verified" : "rejected"} · ${detail}${review}`));
        break;
      }
      case "task.merged":
        this.add(new NoticeView(t, "success", `Task ${event.task} merged from ${event.branch} (${event.commit.slice(0, 8)})`));
        break;
      case "user.message": {
        const feedback = hookFeedback(event.text);
        if (feedback) this.add(new NoticeView(t, "info", `${feedback.event} hook: ${feedback.text}`));
        // Fry's own words, after the lines that say what ended.
        else if (!isNewsLine(event.text)) this.add(new UserMessageView(t, event.text));
        break;
      }
      case "helper.ended": {
        // One that was waited for has its card.
        if (event.waited) break;
        const { tone, text } = helperEndLine(event);
        this.add(new WorkLineView(t, tone, text));
        break;
      }
      case "helper.note":
        this.add(new WorkLineView(t, "warn", `◐ ${event.text}`));
        break;
      case "workflow.result": {
        const level = event.status === "done" ? "success" : event.status === "stopped" ? "warning" : "error";
        const cost = event.cost > 0 ? ` · $${event.cost.toFixed(4)}` : "";
        const head = `Workflow ${event.name} ${event.status === "done" ? "finished" : event.status}${cost} · run ${event.runId.slice(-8)}`;
        const output = event.output.length > 1200 ? `${event.output.slice(0, 1200)}…` : event.output;
        const body = `${event.error ? `${event.error}\n` : ""}${output}`.trim();
        this.add(new NoticeView(t, level, body ? `${head}\n${body}` : head));
        break;
      }
      case "hook.message":
        this.add(new NoticeView(t, "warning", `${event.event} hook: ${event.text}`));
        break;
      case "permission.reviewed":
        // Auto mode: say what the guardian decided. A repeat of an earlier allow is not worth a line.
        if (event.skipped !== "memo" && event.decision !== "ask") {
          this.add(new NoticeView(t, event.decision === "allow" ? "info" : "warning", `🛡 Guardian ${event.decision === "allow" ? "allowed" : "blocked"} ${event.name}: ${event.reason}`));
        }
        break;
      case "assistant.message":
        this.assistantMessage(event);
        break;
      case "tool.result":
        this.toolResult(event);
        break;
      case "notice":
        this.add(new NoticeView(t, event.level, event.text));
        break;
      case "mode.changed": {
        const before = this.container.children[this.insertionPoint() - 1];
        if (before instanceof ModeNoticeView) before.setMode(event.mode);
        else this.add(new ModeNoticeView(t, event.mode));
        break;
      }
      case "user.shell":
        if (this.liveShell) {
          // The live card for a "!" command gives way to the logged result, as in a replay.
          const live = this.liveShell;
          this.container.children = this.container.children.filter((c) => c !== live);
          this.liveShell = undefined;
        }
        this.add(new ShellView(t, event.command, event.output, event.exitCode));
        break;
      case "work.returned":
        this.add(new WorkLineView(t, "plain", `↩ ${returnedLine(event.reason)}`));
        break;
      case "check.report":
        this.add(new WorkLineView(t, "plain", `↩ ${event.text.split("\n")[0]}`));
        break;
      case "turn.proof":
        if (event.line) this.add(new WorkLineView(t, event.line.tone, event.line.text));
        break;
      case "turn.ended":
        this.turnEnded(this.events.length - 1);
        break;
      default:
        // context.snapshot, context.instructions and permission.decided draw nothing.
        break;
    }
  }

  /** An agent backend's tool call: one card per call id, updated as the agent reports. */
  agentTool(state: AgentToolState): AgentToolCardView {
    const { type: _type, ...rest } = state as AgentToolState & { type?: string };
    const existing = this.agentCards.get(rest.callId);
    if (existing) {
      existing.update(rest);
      return existing;
    }
    const agent = this.model?.startsWith("agent/") ? this.model.slice(6) : "agent";
    const card = new AgentToolCardView(this.theme, rest, agent);
    this.agentCards.set(rest.callId, card);
    this.add(card);
    return card;
  }

  /** The agent card for a call id, if one is shown. */
  agentCard(callId: string): AgentToolCardView | undefined {
    return this.agentCards.get(callId);
  }

  // ── live-only events ───────────────────────────────────────────

  /** A model call began: its reply streams into a new view. */
  assistantStarted(): AssistantMessageView {
    const view = new AssistantMessageView(this.theme, this.options);
    this.step = { view, cards: [] };
    this.container.addChild(view);
    return view;
  }

  assistantDelta(kind: "text" | "thinking", text: string): void {
    const view = this.step?.view;
    if (!view) return;
    if (kind === "text") view.appendText(text);
    else view.appendThinking(text);
  }

  /** The model began writing a tool call: show a card with just its name. */
  toolPending(callId: string, name: string): ToolCardView {
    const existing = this.cards.get(callId);
    if (existing) return existing;
    const card = new ToolCardView(this.theme, { callId, name });
    this.cards.set(callId, card);
    this.step?.cards.push(card);
    this.container.addChild(card);
    card.spaced = this.needsSpace(this.container.children.length - 1);
    return card;
  }

  /** A tool call is complete and accepted. */
  toolStarted(call: ToolCallPart): ToolCardView {
    const card = this.cards.get(call.id) ?? this.toolPending(call.id, call.name);
    card.setCall(call);
    return card;
  }

  /** A "!" command started: show it as a running bash card until its result is logged. */
  shellStarted(command: string): void {
    const card = new ToolCardView(this.theme, {
      callId: "user-shell",
      name: "bash",
      call: { type: "toolCall", id: "user-shell", name: "bash", args: { command } },
    });
    this.liveShell = card;
    this.add(card);
    card.spaced = true;
  }

  shellProgress(text: string): void {
    this.liveShell?.appendProgress(text);
  }

  /** Whether a running "!" command's card needs its spinner advanced. */
  get shellCard(): ToolCardView | undefined {
    return this.liveShell;
  }

  toolProgress(callId: string, text: string): void {
    this.cards.get(callId)?.appendProgress(text);
  }

  awaitingApproval(callId: string, awaiting: boolean): void {
    this.cards.get(callId)?.setAwaitingApproval(awaiting);
    this.agentCards.get(callId)?.setAwaitingApproval(awaiting);
  }

  /**
   * Advance the spinners of running cards. With `view`, only cards whose header is within the
   * last `view.rows` lines of the transcript move: changing a line that has scrolled off the
   * screen would force a full redraw on every tick.
   */
  tick(view?: { width: number; rows: number }): void {
    // A running "!" command is always the newest thing in the transcript, so it is on screen.
    if (this.liveShell?.running) this.liveShell.tick();
    // Agent cards are few and only the newest run at once; tick those that are running.
    for (const card of this.agentCards.values()) if (card.running) card.tick();
    let running = 0;
    for (const card of this.cards.values()) if (card.running) running++;
    if (running === 0) return;
    if (!view) {
      for (const card of this.cards.values()) card.tick();
      return;
    }
    const children = this.container.children;
    const heights = children.map((c) => c.render(view.width).length);
    let offset = heights.reduce((a, b) => a + b, 0);
    const top = offset - view.rows;
    for (let i = children.length - 1; i >= 0 && running > 0; i--) {
      offset -= heights[i]!;
      const card = children[i];
      if (!(card instanceof ToolCardView) || !card.running) continue;
      running--;
      if (offset + (card.spaced ? 1 : 0) >= top) card.tick();
    }
  }

  /** At the end of a replay: calls that never got a result are shown as unfinished. */
  finishReplay(): void {
    for (const card of this.cards.values()) card.markUnfinished();
    for (const card of this.agentCards.values()) card.markUnfinished();
    this.cards.clear();
    this.step = undefined;
  }

  // ── internals ──────────────────────────────────────────────────

  /**
   * Where a view for a logged event goes. While a reply is streaming, events logged meanwhile
   * (a mode change, a "!" command) come before that reply in the log, so they go before its
   * view and cards, which is where a replay puts them.
   */
  private insertionPoint(): number {
    const children = this.container.children;
    const at = this.step ? children.indexOf(this.step.view) : -1;
    return at >= 0 ? at : children.length;
  }

  private add(view: Component): void {
    this.container.children.splice(this.insertionPoint(), 0, view);
  }

  private assistantMessage(event: EventOf<"assistant.message">): void {
    const footer = event.stopReason === "toolUse" ? undefined : turnSummary(this.events, this.events.length - 1);
    const step = this.step;
    this.step = undefined;
    let view: AssistantMessageView;
    if (step) {
      view = step.view;
      view.finish(event, footer);
    } else {
      view = AssistantMessageView.fromEvent(this.theme, event, this.options, footer);
      this.add(view);
    }

    // One card per tool call, right after the reply, in the order the model made them.
    const calls = event.parts.filter((p): p is ToolCallPart => p.type === "toolCall");
    const ordered = calls.map((call) => {
      let card = this.cards.get(call.id);
      if (!card) {
        card = new ToolCardView(this.theme, { callId: call.id, name: call.name, call });
        this.cards.set(call.id, card);
      }
      card.setCall(call);
      return card;
    });
    const keep = new Set(ordered);
    for (const card of step?.cards ?? []) {
      // A call the model started but never finished writing is not in the reply.
      if (!keep.has(card)) this.cards.delete(card.callId);
    }
    const children = this.container.children;
    const at = children.indexOf(view);
    const inPlace = ordered.every((card, i) => children[at + 1 + i] === card) && (step?.cards ?? []).every((c) => keep.has(c));
    if (!inPlace) {
      const moving = new Set<Component>([...ordered, ...(step?.cards ?? [])]);
      const rest = children.filter((c) => !moving.has(c));
      rest.splice(rest.indexOf(view) + 1, 0, ...ordered);
      this.container.children = rest;
    }
    const start = this.container.children.indexOf(view) + 1;
    ordered.forEach((card, i) => {
      card.spaced = this.needsSpace(start + i);
    });
  }

  /** A turn that stopped before the model answered still gets its summary line. */
  private turnEnded(index: number): void {
    for (let i = index - 1; i >= 0; i--) {
      const e = this.events[i]!;
      if (e.type === "user.message") return;
      if (e.type !== "assistant.message") continue;
      if (e.stopReason !== "toolUse") return; // the reply already drew the summary
      const footer = turnSummary(this.events, index);
      if (footer) this.add(new TurnFooterView(this.theme, footer));
      return;
    }
  }

  private toolResult(event: EventOf<"tool.result">): void {
    let card = this.cards.get(event.callId);
    if (!card) {
      // A result without a call in view: show it on its own.
      card = new ToolCardView(this.theme, { callId: event.callId, name: event.name });
      this.add(card);
      card.spaced = this.needsSpace(this.container.children.indexOf(card));
    }
    card.finish(event);
    this.cards.delete(event.callId);
  }

  /** A card starts with a blank line unless the nearest visible view before it is another card. */
  private needsSpace(index: number): boolean {
    const children = this.container.children;
    for (let i = index - 1; i >= 0; i--) {
      const c = children[i];
      if (c instanceof AssistantMessageView && c.empty) continue;
      return !(c instanceof ToolCardView);
    }
    return true;
  }
}

/**
 * Build the views for logged events. Used to show a resumed session and by `fry replay`,
 * so a replay draws exactly what the live session drew.
 */
export function viewsForEvents(theme: Theme, events: readonly LoggedEvent[], options: TranscriptOptions): Component[] {
  const container = new Container();
  const builder = new TranscriptBuilder(theme, container, options);
  for (const event of events) builder.logged(event);
  builder.finishReplay();
  return container.children;
}

/** Render a whole session to plain lines at a fixed width, without a live terminal. */
export function renderTranscript(theme: Theme, events: readonly LoggedEvent[], width: number, options: TranscriptOptions): string[] {
  return viewsForEvents(theme, events, options).flatMap((v) => [...v.render(width)]);
}

/** "agent/claude/haiku" → "the claude agent · Haiku"; "anthropic/claude-opus-5-5" → "Opus 5.5 (anthropic)". */
function describeModel(ref: string): string {
  if (ref.startsWith("agent/")) {
    const [agent, ...rest] = ref.slice(6).split("/");
    return `the ${agent} agent · ${rest.length > 0 ? prettyModel(rest.join("/")) : "its default model"}`;
  }
  const slash = ref.indexOf("/");
  if (slash < 0) return ref;
  const provider = ref.slice(0, slash);
  return provider === "demo" ? "the offline demo model" : `${prettyModel(ref.slice(slash + 1))} (${provider})`;
}
