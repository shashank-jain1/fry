import type { TodoItem } from "@fry/core";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";
import { plural } from "./tools.js";

/** Items shown before the list is shortened. */
const MAX_ITEMS = 10;

/**
 * The task list, pinned above the editor while any item is unfinished: done items dimmed,
 * the current item highlighted, pending items plain. When everything is done and Fry is idle
 * it folds to a single line. Draws nothing while the list is empty.
 */
export class TodoPanel implements Component {
  private todos: TodoItem[] = [];
  private busy = false;
  private key = "";
  private cache?: { width: number; lines: string[] };

  constructor(private readonly theme: Theme) {}

  update(todos: readonly TodoItem[], busy: boolean): void {
    const key = JSON.stringify(todos);
    if (key === this.key && busy === this.busy) return;
    this.key = key;
    this.todos = todos.map((t) => ({ content: t.content, status: t.status }));
    this.busy = busy;
    this.invalidate();
  }

  get items(): readonly TodoItem[] {
    return this.todos;
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const lines = this.draw().map((l) => (visibleWidth(l) > width ? truncateToWidth(l, width) : l));
    this.cache = { width, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }

  private draw(): string[] {
    const t = this.theme;
    const todos = this.todos;
    if (todos.length === 0) return [];
    const done = todos.filter((x) => x.status === "completed").length;
    if (done === todos.length && !this.busy) {
      return ["", ` ${t.fg("success", "✓")} ${t.fg("muted", `${plural(todos.length, "task")} done`)}`];
    }

    const lines = ["", ` ${t.fg("text", "Tasks", { bold: true })} ${t.fg("faint", `${done}/${todos.length}`)}`];
    let shown: readonly TodoItem[] = todos;
    let hiddenDone = 0;
    if (todos.length > MAX_ITEMS) {
      // Fold finished items into one line and keep what is left to do.
      shown = todos.filter((x) => x.status !== "completed");
      hiddenDone = done;
    }
    if (hiddenDone > 0) lines.push(`   ${t.fg("faint", "✓")} ${t.fg("faint", `${hiddenDone} completed`)}`);
    const room = hiddenDone > 0 ? MAX_ITEMS - 1 : MAX_ITEMS;
    for (const item of shown.slice(0, room)) lines.push(`   ${todoLine(t, item)}`);
    if (shown.length > room) lines.push(`   ${t.fg("faint", `… ${shown.length - room} more`)}`);
    return lines;
  }
}

/** One task with its status glyph. Also used by /todos. */
export function todoLine(t: Theme, item: TodoItem): string {
  const text = item.content.replace(/\s+/g, " ").trim();
  if (item.status === "completed") return `${t.fg("faint", "✓")} ${t.fg("faint", text, { strikethrough: true })}`;
  if (item.status === "in_progress") return `${t.fg("accent", "▸", { bold: true })} ${t.fg("accent", text, { bold: true })}`;
  return `${t.fg("muted", "○")} ${t.fg("text", text)}`;
}
