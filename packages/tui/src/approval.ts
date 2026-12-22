import type { PermissionRequest } from "@fry/core";
import { type Component, type Focusable, Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";
import { cleanLine, plural } from "./tools.js";

/** The user's answer to a permission request; matches `Session.respond`. */
export interface ApprovalAnswer {
  decision: "allow-once" | "allow-session" | "deny";
  feedback?: string;
  /** Run this command instead. */
  command?: string;
}

export interface ApprovalPanelOptions {
  /**
   * Enter and number keys are ignored for this long after a new request appears, so a
   * keystroke meant for the editor cannot approve something by accident.
   */
  armDelayMs?: number;
  now?: () => number;
}

const MAX_TITLE_LINES = 6;
const MAX_DETAIL_LINES = 15;

/**
 * Shown in place of the editor while a tool call waits for approval. One request at a
 * time: allow once, allow for the session (adds the suggested rule), or deny and tell Fry
 * what to do instead, typed into a one-line input inside the panel.
 *
 * Keys: ↑/↓ or 1/2/3 choose, enter confirms, esc denies. In the feedback input, enter sends
 * (an empty line denies without feedback) and esc goes back to the choices.
 */
export class ApprovalPanel implements Component, Focusable {
  onDecision?: (callId: string, answer: ApprovalAnswer) => void;
  private request?: PermissionRequest;
  private position = { index: 1, total: 1 };
  private selected = 0;
  private mode: "choose" | "feedback" | "command" = "choose";
  /** Allow every waiting request that is not a review gate. */
  onAllowAll?: () => void;
  private decided = false;
  private shownAt = 0;
  private isFocused = false;
  private readonly input: Input;
  private readonly armDelayMs: number;
  private readonly now: () => number;

  constructor(
    private readonly theme: Theme,
    options: ApprovalPanelOptions = {},
  ) {
    this.armDelayMs = options.armDelayMs ?? 300;
    this.now = options.now ?? (() => performance.now());
    this.input = new Input({ prompt: "", placeholder: "what should Fry do instead?", placeholderStyle: (s) => theme.fg("faint", s) });
    this.input.onSubmit = (value) => {
      const feedback = value.trim();
      if (this.mode === "command") {
        if (feedback) this.decide({ decision: "allow-once", ...(feedback === this.command() ? {} : { command: feedback }) });
        return;
      }
      this.decide({ decision: "deny", ...(feedback ? { feedback } : {}) });
    };
    this.input.onEscape = () => this.leaveFeedback();
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.input.focused = value && this.mode !== "choose";
  }

  /** The request on screen. */
  get current(): PermissionRequest | undefined {
    return this.request;
  }

  /** Whether the feedback input is open. */
  get typingFeedback(): boolean {
    return this.mode === "feedback";
  }

  /** The command being approved, when it is one line that can be changed here. */
  private command(): string | undefined {
    const r = this.request;
    if (!r || r.tool !== "bash" || r.agent || r.gate || !r.title.startsWith("$ ") || r.title.includes("\n")) return undefined;
    return r.title.slice(2).replace(/ {2}\(outside the sandbox\)$/, "");
  }

  /** Show a request. Showing the same request again only updates the "1 of N" count. */
  show(request: PermissionRequest, position: { index: number; total: number } = { index: 1, total: 1 }): void {
    if (this.request?.callId !== request.callId) {
      this.request = request;
      this.selected = 0;
      this.decided = false;
      this.input.setValue("");
      this.setMode("choose");
      this.shownAt = this.now();
    }
    this.position = position;
  }

  clear(): void {
    this.request = undefined;
    this.setMode("choose");
  }

  handleInput(data: string): void {
    if (!this.request || this.decided) return;
    if (this.mode !== "choose") {
      if (matchesKey(data, Key.escape)) this.leaveFeedback();
      else this.input.handleInput(data);
      return;
    }
    if (matchesKey(data, Key.escape)) {
      this.decide({ decision: "deny" });
      return;
    }
    const choices = this.choices();
    if (matchesKey(data, Key.up)) {
      this.selected = (this.selected + choices.length - 1) % choices.length;
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, Key.tab)) {
      this.selected = (this.selected + 1) % choices.length;
      return;
    }
    if (/^[1-9]$/.test(data) && Number(data) <= choices.length) {
      if (this.armed()) this.selected = Number(data) - 1;
      return;
    }
    if (matchesKey(data, Key.enter) || data === "\n") {
      if (!this.armed()) return;
      const choice = choices[this.selected]!.value;
      if (choice === "feedback") this.setMode("feedback");
      else if (choice === "all") this.onAllowAll?.();
      else if (choice === "command") {
        this.input.setValue(this.command() ?? "");
        this.setMode("command");
      }
      else this.decide({ decision: choice });
    }
  }

  /** The answers offered. A review gate (Phase 8) is allowed one action at a time, never for the session. */
  private choices(): { label: string; value: "allow-once" | "allow-session" | "feedback" | "all" | "command" }[] {
    const r = this.request!;
    return [
      { label: "Yes", value: "allow-once" },
      ...(r.gate ? [] : [{ label: `Yes, and allow "${r.suggestedRule}" for this session`, value: "allow-session" as const }]),
      { label: "No, and tell Fry what to do instead", value: "feedback" },
      ...(this.command() ? [{ label: "Change the command, then run it", value: "command" as const }] : []),
      ...(this.position.total > 1 && !r.gate ? [{ label: `Yes to all ${this.position.total} that wait`, value: "all" as const }] : []),
    ];
  }

  render(width: number): string[] {
    const r = this.request;
    if (!r) return [];
    const t = this.theme;
    const w = Math.max(width, 24);
    const inner = w - 4;
    const border = (s: string) => t.fg("accent", s);
    const row = (content: string) => {
      const cut = visibleWidth(content) > inner ? truncateToWidth(content, inner) : content;
      return `${border("│")} ${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut)))} ${border("│")}`;
    };

    const count = this.position.total > 1 ? ` (${this.position.index} of ${this.position.total})` : "";
    const heading = truncateToWidth(` ${r.agent ? `The ${r.agent.id} agent asks for approval` : headingFor(r.tool)}${count} `, Math.max(inner - 1, 1));
    const lines = [`${border("╭─")}${t.fg("gold", heading, { bold: true })}${border(`${"─".repeat(Math.max(0, w - 3 - visibleWidth(heading)))}╮`)}`];

    const title = cleanLine(r.title.replace(/\n/g, " "));
    const wrapped = wrapTextWithAnsi(title, inner);
    for (const l of wrapped.slice(0, MAX_TITLE_LINES)) lines.push(row(t.fg("text", l, { bold: true })));
    if (wrapped.length > MAX_TITLE_LINES) lines.push(row(t.fg("faint", "…")));
    if (r.review) for (const l of wrapTextWithAnsi(`🛡 ${cleanLine(r.review)}`, inner).slice(0, 3)) lines.push(row(t.fg("thinking", l)));

    if (r.detail?.trim()) {
      const detail = r.detail.replace(/\n+$/, "").split("\n").map(cleanLine);
      lines.push(row(""));
      for (const l of detail.slice(0, MAX_DETAIL_LINES)) lines.push(row(detailLine(t, l)));
      if (detail.length > MAX_DETAIL_LINES) lines.push(row(t.fg("faint", `… ${plural(detail.length - MAX_DETAIL_LINES, "more line")}`)));
    }

    lines.push(row(""));
    if (r.undo) for (const l of wrapTextWithAnsi(r.undo, inner)) lines.push(row(t.fg("muted", l)));
    if (r.gate) lines.push(row(t.fg("warning", `Fry always asks: ${cleanLine(r.gate)}`)));
    const options = this.choices().map((c) => c.label);
    options.forEach((label, i) => {
      const chosen = i === this.selected;
      const text = `${i + 1}. ${label}`;
      lines.push(row(chosen ? `${t.fg("accent", "›", { bold: true })} ${t.fg("gold", text, { bold: true })}` : `  ${t.fg("text", text)}`));
    });
    if (this.mode !== "choose") {
      const prefix = `    ${t.fg("accent", "↳")} `;
      const field = this.input.render(Math.max(inner - visibleWidth(prefix), 4))[0] ?? "";
      lines.push(row(prefix + field));
    }
    lines.push(row(""));
    const hint = this.mode === "feedback" ? "enter send · esc back" : this.mode === "command" ? "enter run this · esc back" : "↑↓ choose · enter confirm · esc deny";
    lines.push(row(t.fg("faint", hint)));
    lines.push(border(`╰${"─".repeat(w - 2)}╯`));
    return lines;
  }

  invalidate(): void {
    this.input.invalidate();
  }

  private armed(): boolean {
    return this.now() - this.shownAt >= this.armDelayMs;
  }

  /** Esc in the feedback input: drop what was typed and go back to the choices. */
  private leaveFeedback(): void {
    this.input.setValue("");
    this.setMode("choose");
  }

  private setMode(mode: "choose" | "feedback" | "command"): void {
    this.mode = mode;
    this.input.focused = this.isFocused && mode !== "choose";
  }

  private decide(answer: ApprovalAnswer): void {
    const r = this.request;
    if (!r || this.decided) return;
    this.decided = true;
    this.setMode("choose");
    this.onDecision?.(r.callId, answer);
  }
}

function headingFor(tool: string): string {
  switch (tool) {
    case "bash":
      return "Fry wants to run a command";
    case "edit":
      return "Fry wants to edit a file";
    case "write":
      return "Fry wants to write a file";
    case "read":
      return "Fry wants to read a file";
    case "grep":
    case "glob":
      return "Fry wants to search files";
    default:
      return `Fry wants to use ${tool}`;
  }
}

/** Colour diff-like lines: additions green, deletions red, hunk headers dim. */
function detailLine(t: Theme, line: string): string {
  if (/^(\+\+\+|---)\s/.test(line) || line.startsWith("@@") || line.startsWith("…")) return t.fg("faint", line);
  if (line.startsWith("+")) return t.fg("success", line);
  if (line.startsWith("-")) return t.fg("error", line);
  return t.fg("muted", line);
}
