/**
 * Pickers and the key prompt. They open in place of the input box at the bottom of the
 * screen, like the approval panel, so they are always on screen and never float over the
 * conversation.
 */
import { type Component, Key, matchesKey, type SelectItem, SelectList, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";

export interface PickerOptions {
  title: string;
  /** Shown under the list, e.g. what esc does. */
  hint?: string;
  /** How many rows the list may use. */
  maxVisible?: number;
  /** Item to select first. */
  selected?: string;
}

/** A filtered list: type to filter, ↑↓ to move, enter to choose, esc to close or go back. */
export class Picker implements Component {
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
  /** The highlighted item changed (arrow keys or filtering): the /theme picker previews it. */
  onHighlight?: (item: SelectItem) => void;
  private list: SelectList;
  private filter = "";
  private readonly maxVisible: number;

  constructor(
    private readonly theme: Theme,
    private readonly items: SelectItem[],
    private readonly opts: PickerOptions,
  ) {
    this.maxVisible = Math.max(3, opts.maxVisible ?? 12);
    this.list = this.makeList(items);
    const at = opts.selected ? items.findIndex((i) => i.value === opts.selected) : -1;
    if (at >= 0) this.list.setSelectedIndex(at);
  }

  private makeList(items: SelectItem[]): SelectList {
    const list = new SelectList(items, this.maxVisible, this.theme.selectList(), { minPrimaryColumnWidth: 18, maxPrimaryColumnWidth: 42 });
    list.onSelect = (item) => this.onSelect?.(item);
    list.onCancel = () => this.onCancel?.();
    list.onSelectionChange = (item) => this.onHighlight?.(item);
    return list;
  }

  /** Every word typed must appear in the item's name or description, in any case. */
  private applyFilter(): void {
    const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
    const shown = this.items.filter((i) => {
      const hay = `${i.label} ${i.description ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    this.list = this.makeList(shown);
    this.shown = shown.length;
    const first = this.list.getSelectedItem();
    if (first) this.onHighlight?.(first);
  }

  private shown = -1;

  get filterText(): string {
    return this.filter;
  }

  render(width: number): string[] {
    const t = this.theme;
    const title = ` ${t.fg("accent", this.opts.title, { bold: true })}`;
    const filter = this.filter ? `${t.fg("faint", "filter ")}${t.fg("gold", this.filter)} ` : t.fg("faint", "type to filter ");
    const gap = Math.max(1, width - visibleWidth(title) - visibleWidth(filter));
    const hint = this.opts.hint ?? "↑↓ move · enter choose · esc close";
    return [
      t.fg("accent", "─".repeat(Math.max(0, width))),
      truncateToWidth(title + " ".repeat(gap) + filter, width),
      ...(this.shown === 0 ? [truncateToWidth(`  ${t.fg("muted", "Nothing matches. Backspace to widen the filter.")}`, width)] : this.list.render(width)),
      truncateToWidth(` ${t.fg("faint", hint)}`, width),
    ];
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.backspace)) {
      this.filter = this.filter.slice(0, -1);
      this.applyFilter();
    } else if (isPrintable(data)) {
      this.filter += data;
      this.applyFilter();
    } else {
      this.list.handleInput(data);
    }
  }

  invalidate(): void {
    this.list.invalidate();
  }
}

/** A one-line prompt that never shows what is typed: for API keys. */
export class SecretPrompt implements Component {
  onSubmit?: (value: string) => void;
  onCancel?: () => void;
  private value = "";

  constructor(
    private readonly theme: Theme,
    private readonly title: string,
    private readonly note: string,
  ) {}

  render(width: number): string[] {
    const t = this.theme;
    const dots = this.value ? t.fg("gold", "•".repeat(Math.min(this.value.length, 40))) + t.fg("faint", ` ${this.value.length} characters`) : t.fg("faint", "paste or type the key");
    return [
      t.fg("accent", "─".repeat(Math.max(0, width))),
      truncateToWidth(` ${t.fg("accent", this.title, { bold: true })}`, width),
      truncateToWidth(` ${t.fg("accent", "›")} ${dots}`, width),
      ...this.note.split("\n").map((line) => truncateToWidth(` ${t.fg("faint", line)}`, width)),
    ];
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) return this.onCancel?.();
    if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") return this.onSubmit?.(this.value.trim());
    if (matchesKey(data, Key.backspace)) {
      this.value = this.value.slice(0, -1);
      return;
    }
    // Pasted text arrives in one piece, possibly wrapped in bracketed-paste markers.
    const text = data.replace(/\x1b\[20[01]~/g, "").replace(/[\r\n]/g, "");
    if (text && !text.startsWith("\x1b") && [...text].every((c) => c >= " " && c !== "\x7f")) this.value += text;
  }

  invalidate(): void {}
}

function isPrintable(data: string): boolean {
  return data.length > 0 && !data.startsWith("\x1b") && [...data].every((c) => c >= " " && c !== "\x7f");
}
