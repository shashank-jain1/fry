import type { Question, QuestionAnswer, QuestionRequest } from "@fry/core";
import { type Component, type Focusable, Input, Key, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";
import { cleanLine } from "./tools.js";

const MAX_PLAN_LINES = 24;

interface Choice {
  label: string;
  detail?: string;
  value: number | "words" | "decide";
}

/**
 * Shown in place of the editor while Fry, or an MCP server, asks something (Phase 11 §3): one
 * question at a time, its options, an answer in the user's own words, or "you decide".
 *
 * Keys: ↑/↓ or a number choose, enter confirms, space ticks when several may be chosen, esc leaves
 * it to Fry (a plan is then not approved).
 */
export class QuestionPanel implements Component, Focusable {
  onAnswer?: (id: string, answers: QuestionAnswer[]) => void;
  private request?: QuestionRequest;
  private at = 0;
  private answers: QuestionAnswer[] = [];
  private selected = 0;
  private ticked = new Set<number>();
  private typing = false;
  private shownAt = 0;
  private isFocused = false;
  private readonly input: Input;
  private readonly armDelayMs: number;
  private readonly now: () => number;

  constructor(
    private readonly theme: Theme,
    options: { armDelayMs?: number; now?: () => number } = {},
  ) {
    // A key meant for the editor must not answer a question that has just appeared.
    this.armDelayMs = options.armDelayMs ?? 300;
    this.now = options.now ?? (() => performance.now());
    this.input = new Input({ prompt: "", placeholder: "your answer", placeholderStyle: (s) => theme.fg("faint", s) });
    this.input.onSubmit = (value) => {
      const text = value.trim();
      if (text) this.settle({ ...(this.ticked.size > 0 ? { choices: [...this.ticked].sort() } : {}), text });
    };
    this.input.onEscape = () => this.stopTyping();
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.input.focused = value && this.typing;
  }

  get current(): QuestionRequest | undefined {
    return this.request;
  }

  show(request: QuestionRequest): void {
    if (this.request?.id === request.id) return;
    this.request = request;
    this.answers = [];
    this.open(0);
  }

  clear(): void {
    this.request = undefined;
    this.typing = false;
  }

  private get question(): Question | undefined {
    return this.request?.questions[this.at];
  }

  private open(at: number): void {
    this.at = at;
    this.selected = 0;
    this.ticked.clear();
    this.shownAt = this.now();
    this.input.setValue("");
    this.setTyping(this.question?.options.length === 0);
  }

  private choices(): Choice[] {
    const q = this.question;
    if (!q) return [];
    return [
      ...q.options.map((o, i) => ({ label: o.label, ...(o.detail ? { detail: o.detail } : {}), value: i })),
      { label: this.request?.plan ? "Change it: say what" : "Something else", value: "words" as const },
      ...(this.request?.plan ? [] : [{ label: "You decide", value: "decide" as const }]),
    ];
  }

  handleInput(data: string): void {
    const q = this.question;
    if (!q) return;
    if (this.typing) {
      if (matchesKey(data, Key.escape)) this.stopTyping();
      else this.input.handleInput(data);
      return;
    }
    const armed = this.now() - this.shownAt >= this.armDelayMs;
    if (matchesKey(data, Key.escape)) return this.settle({});
    const choices = this.choices();
    if (matchesKey(data, Key.up)) this.selected = (this.selected + choices.length - 1) % choices.length;
    else if (matchesKey(data, Key.down) || matchesKey(data, Key.tab)) this.selected = (this.selected + 1) % choices.length;
    else if (/^[1-9]$/.test(data) && Number(data) <= choices.length && armed) this.selected = Number(data) - 1;
    else if (matchesKey(data, Key.space) && q.multiple) {
      const value = choices[this.selected]!.value;
      if (typeof value === "number" && !this.ticked.delete(value)) this.ticked.add(value);
    } else if ((matchesKey(data, Key.enter) || data === "\n") && armed) {
      const { value } = choices[this.selected]!;
      if (value === "words") this.setTyping(true);
      else if (value === "decide") this.settle({});
      else this.settle({ choices: q.multiple && this.ticked.size > 0 ? [...this.ticked].sort() : [value] });
    }
  }

  private settle(answer: QuestionAnswer): void {
    const r = this.request;
    if (!r) return;
    this.answers[this.at] = answer;
    if (this.at + 1 < r.questions.length) return this.open(this.at + 1);
    this.setTyping(false);
    this.onAnswer?.(r.id, this.answers);
  }

  private stopTyping(): void {
    this.input.setValue("");
    if (this.question?.options.length === 0) this.settle({});
    else this.setTyping(false);
  }

  private setTyping(on: boolean): void {
    this.typing = on;
    this.input.focused = this.isFocused && on;
  }

  render(width: number): string[] {
    const r = this.request;
    const q = this.question;
    if (!r || !q) return [];
    const t = this.theme;
    const w = Math.max(width, 24);
    const inner = w - 4;
    const border = (s: string) => t.fg("accent", s);
    const row = (content: string) => {
      const cut = visibleWidth(content) > inner ? truncateToWidth(content, inner) : content;
      return `${border("│")} ${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut)))} ${border("│")}`;
    };
    const wrap = (text: string, style: (s: string) => string) => wrapTextWithAnsi(cleanLine(text.replace(/\s*\n\s*/g, " ")), inner).map((l) => row(style(l)));

    const count = r.questions.length > 1 ? ` (${this.at + 1} of ${r.questions.length})` : "";
    const who = r.from ? `The MCP server ${cleanLine(r.from)} asks` : r.plan ? "Fry has a plan" : "Fry asks";
    const heading = truncateToWidth(` ${who}${count} `, Math.max(inner - 1, 1));
    const lines = [`${border("╭─")}${t.fg("gold", heading, { bold: true })}${border(`${"─".repeat(Math.max(0, w - 3 - visibleWidth(heading)))}╮`)}`];
    if (r.plan) {
      const plan = new Markdown(r.plan, 0, 0, t.markdown()).render(inner);
      for (const l of plan.slice(0, MAX_PLAN_LINES)) lines.push(row(l));
      if (plan.length > MAX_PLAN_LINES) lines.push(row(t.fg("faint", `… ${plan.length - MAX_PLAN_LINES} more lines`)));
      lines.push(row(""));
    }
    lines.push(...wrap(q.question, (s) => t.fg("text", s, { bold: true })));
    if (q.why) lines.push(...wrap(q.why, (s) => t.fg("muted", s)));
    lines.push(row(""));
    if (q.options.length > 0) {
      for (const [i, c] of this.choices().entries()) {
        const on = i === this.selected;
        const tick = q.multiple && typeof c.value === "number" ? (this.ticked.has(c.value) ? "[x] " : "[ ] ") : "";
        const text = `${i + 1}. ${tick}${cleanLine(c.label)}`;
        const detail = c.detail ? t.fg("faint", ` · ${cleanLine(c.detail)}`) : "";
        lines.push(row(`${on ? `${t.fg("accent", "›", { bold: true })} ${t.fg("gold", text, { bold: true })}` : `  ${t.fg("text", text)}`}${detail}`));
      }
    }
    if (this.typing) {
      const prefix = `    ${t.fg("accent", "↳")} `;
      lines.push(row(prefix + (this.input.render(Math.max(inner - visibleWidth(prefix), 4))[0] ?? "")));
    }
    lines.push(row(""));
    const leave = r.plan ? "esc not now" : r.from ? "esc no answer" : "esc you decide";
    lines.push(row(t.fg("faint", this.typing ? `enter send · ${q.options.length === 0 ? leave : "esc back"}` : `↑↓ choose${q.multiple ? " · space tick" : ""} · enter confirm · ${leave}`)));
    lines.push(border(`╰${"─".repeat(w - 2)}╯`));
    return lines;
  }

  invalidate(): void {
    this.input.invalidate();
  }
}
