import { helperCost, helperMark, helperNow, helperTime, type HelperView } from "@fry/core";
import { type Component, type Container, type Focusable, Input, Key, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";

/** Rows shown before the list is shortened. */
const MAX_ROWS = 6;

const waitsForUser = (h: HelperView) => h.status === "unfinished" || Boolean(h.end?.kept);

function markColor(h: HelperView): "warning" | "accent" | "success" | "error" | "faint" {
  if (h.asking || h.stuck || h.status === "partly" || h.status === "unfinished") return "warning";
  if (h.status === "running" || h.status === "checking") return "accent";
  if (h.status === "done") return h.end?.kept ? "warning" : "success";
  return h.status === "failed" ? "error" : "faint";
}

function row(t: Theme, h: HelperView): string {
  const facts = [h.status === "waiting" || h.status === "unfinished" ? "" : helperTime(h), helperCost(h)].filter(Boolean).join(" · ");
  return ` ${t.fg(markColor(h), helperMark(h))} ${t.fg("accent", h.id)} ${t.fg("text", h.description)} ${t.fg("faint", `${facts}${facts ? " · " : ""}${helperNow(h).replace(/\s+/g, " ")}`)}`;
}

/** Helpers at work, and those whose work waits for a word from the user. Draws nothing when there are none. */
export class HelpersPanel implements Component {
  private list: readonly HelperView[] = [];

  constructor(private readonly theme: Theme) {}

  update(list: readonly HelperView[]): void {
    this.list = list.filter((h) => !h.endedAt || waitsForUser(h));
  }

  render(width: number): string[] {
    const t = this.theme;
    if (this.list.length === 0) return [];
    const atWork = this.list.filter((h) => !waitsForUser(h)).length;
    const lines = ["", ` ${t.fg("text", "Helpers", { bold: true })} ${t.fg("faint", `${atWork > 0 ? `${atWork} at work` : "their work waits for you"} · /helpers opens one`)}`];
    for (const h of this.list.slice(0, MAX_ROWS)) lines.push(row(t, h));
    if (this.list.length > MAX_ROWS) lines.push(t.fg("faint", `   and ${this.list.length - MAX_ROWS} more`));
    return lines.map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
  }

  invalidate(): void {}
}

/** One helper's conversation, live, in place of the input box. What is typed goes to it. */
export class HelperPanel implements Component, Focusable {
  onSend?: (text: string) => void;
  onClose?: () => void;
  private readonly input: Input;
  /** Lines scrolled up from the end. */
  private back = 0;

  constructor(
    private readonly theme: Theme,
    private readonly opts: { view: () => HelperView | undefined; transcript: Container; rows: () => number },
  ) {
    this.input = new Input({ prompt: " › ", placeholder: "a message for this helper", placeholderStyle: (s) => theme.fg("faint", s) });
    this.input.onSubmit = (text) => {
      if (!text.trim()) return;
      this.input.setValue("");
      this.back = 0;
      this.onSend?.(text.trim());
    };
  }

  get focused(): boolean {
    return this.input.focused;
  }

  set focused(on: boolean) {
    this.input.focused = on;
  }

  render(width: number): string[] {
    const t = this.theme;
    const h = this.opts.view();
    const rows = Math.max(4, this.opts.rows());
    const lines = this.opts.transcript.render(width);
    this.back = Math.min(this.back, Math.max(0, lines.length - rows));
    const end = lines.length - this.back;
    const shown = lines.slice(Math.max(0, end - rows), end);
    const more = this.back > 0 ? ` · ${this.back} lines below` : "";
    return [
      t.fg("accent", "─".repeat(Math.max(0, width))),
      truncateToWidth(h ? `${row(t, h)}${h.model ? t.fg("faint", ` · ${h.model}`) : ""}` : ` ${t.fg("muted", "This helper is gone.")}`, width),
      ...(shown.length > 0 ? shown : [t.fg("faint", "  It has not begun yet.")]),
      ...this.input.render(width),
      truncateToWidth(` ${t.fg("faint", `enter send · page up/down scroll${more} · esc back · it goes on without you`)}`, width),
    ];
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) return this.onClose?.();
    const page = Math.max(3, this.opts.rows() - 2);
    if (matchesKey(data, Key.pageUp)) this.back += page;
    else if (matchesKey(data, Key.pageDown)) this.back = Math.max(0, this.back - page);
    else if (matchesKey(data, Key.up)) this.back += 1;
    else if (matchesKey(data, Key.down)) this.back = Math.max(0, this.back - 1);
    else this.input.handleInput(data);
  }

  invalidate(): void {
    this.input.invalidate();
    this.opts.transcript.invalidate();
  }
}
