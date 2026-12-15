import { TaskBoard, type TaskRow, type WorkflowEvent, type WorkflowResult } from "@fry/core";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatCost, modelLabel } from "./format.js";
import type { Theme } from "./theme.js";
import { SPINNER } from "./tools.js";

const MAX_ROWS = 12;

interface Row {
  path: string;
  status: "started" | "running" | "finished" | "failed" | "skipped" | "reused";
  model?: string;
  cost?: number;
  error?: string;
  progress?: string;
}

/**
 * The live step list of a running workflow, pinned above the editor like the task list:
 * a spinner on running steps, ✓ finished, ✗ failed, ⊘ skipped, ↺ reused from an earlier run.
 * Draws nothing when no workflow is running.
 */
export class WorkflowPanel implements Component {
  private name = "";
  private rows: Row[] = [];
  private frame = 0;
  private active = false;
  private cost = 0;
  /** Manager runs report tasks; then the panel shows one row per task instead of every step. */
  private board = new TaskBoard();
  private tasks = false;
  private cache?: { width: number; lines: string[] };

  constructor(private readonly theme: Theme) {}

  start(name: string): void {
    this.name = name;
    this.rows = [];
    this.cost = 0;
    this.board = new TaskBoard();
    this.tasks = false;
    this.active = true;
    this.invalidate();
  }

  get running(): boolean {
    return this.active;
  }

  apply(event: WorkflowEvent): void {
    if (this.board.apply(event) && event.type === "task") this.tasks = true;
    if (event.type === "step") {
      let row = this.rows.find((r) => r.path === event.path);
      if (!row) {
        row = { path: event.path, status: event.status };
        this.rows.push(row);
      }
      row.status = event.status;
      if (event.model) row.model = event.model;
      if (event.cost !== undefined) {
        this.cost += event.cost - (row.cost ?? 0);
        row.cost = event.cost;
      }
      if (event.error) row.error = event.error;
      if (event.status !== "started" && event.status !== "running") delete row.progress;
    } else if (event.type === "progress") {
      const row = this.rows.find((r) => r.path === event.path);
      if (row) row.progress = event.text.replace(/\s+/g, " ").trim();
    }
    this.invalidate();
  }

  finish(_result: WorkflowResult): void {
    this.active = false;
    this.rows = [];
    this.invalidate();
  }

  /** Advance spinners; true when something changed. */
  tick(): boolean {
    const busy = this.tasks
      ? this.board.rows().some((r) => r.status === "planning" || r.status === "working" || r.status === "verifying")
      : this.rows.some((r) => r.status === "started" || r.status === "running");
    if (!this.active || !busy) return false;
    this.frame++;
    this.invalidate();
    return true;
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
    if (!this.active) return [];
    if (this.tasks) return this.drawBoard();
    const t = this.theme;
    const done = this.rows.filter((r) => r.status === "finished" || r.status === "reused" || r.status === "skipped").length;
    const cost = this.cost > 0 ? ` · ${formatCost(this.cost)}` : "";
    const lines = ["", ` ${t.fg("text", `Workflow ${this.name}`, { bold: true })} ${t.fg("faint", `${done}/${this.rows.length} steps${cost} · esc to stop`)}`];
    const rows = this.rows.length > MAX_ROWS ? this.rows.slice(-MAX_ROWS) : this.rows;
    if (rows.length < this.rows.length) lines.push(`   ${t.fg("faint", `… ${this.rows.length - rows.length} earlier steps`)}`);
    for (const r of rows) {
      const meta = [r.model ? modelLabel(r.model) : "", r.cost ? formatCost(r.cost) : ""].filter(Boolean).join(" · ");
      lines.push(`   ${this.glyph(r)} ${t.fg(r.status === "failed" ? "error" : r.status === "skipped" || r.status === "reused" ? "faint" : "text", r.path)}${meta ? t.fg("faint", `  ${meta}`) : ""}`);
      if (r.error && r.status === "failed") lines.push(`     ${t.fg("error", r.error.split("\n")[0]!)}`);
      else if (r.progress) lines.push(`     ${t.fg("faint", r.progress)}`);
    }
    return lines;
  }

  /** The task board of a manager run: who works on what, and how each task stands. */
  private drawBoard(): string[] {
    const t = this.theme;
    const rows = this.board.rows().filter((r) => r.id !== "plan" || r.status === "planning");
    const settled = rows.filter((r) => r.status === "merged" || r.status === "passed" || r.status === "failed").length;
    const cost = this.cost > 0 ? ` · ${formatCost(this.cost)}` : "";
    const lines = ["", ` ${t.fg("text", `Delegated · ${this.name}`, { bold: true })} ${t.fg("faint", `${settled}/${rows.length} tasks settled${cost} · esc to stop`)}`];
    const now = Date.now();
    for (const r of rows.slice(-MAX_ROWS)) {
      const secs = r.startedAt ? Math.round(((r.endedAt ?? now) - r.startedAt) / 1000) : 0;
      const time = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
      const meta = [r.agent, r.status, r.tool ?? "", secs > 0 ? time : "", r.cost > 0 ? formatCost(r.cost) : ""].filter(Boolean).join(" · ");
      const color = r.status === "failed" ? "error" : r.status === "merged" || r.status === "passed" ? "text" : "text";
      lines.push(`   ${this.taskGlyph(r)} ${t.fg(color, r.title)}${t.fg("faint", `  ${meta}`)}`);
      if (r.reasons[0] && (r.status === "failed" || r.status === "passed")) lines.push(`     ${t.fg(r.status === "failed" ? "error" : "faint", r.reasons[0].split("\n")[0]!)}`);
    }
    return lines;
  }

  private taskGlyph(r: TaskRow): string {
    const t = this.theme;
    switch (r.status) {
      case "merged":
        return t.fg("success", "✓");
      case "passed":
        return t.fg("success", "◆");
      case "failed":
        return t.fg("error", "✗");
      default:
        return t.fg("accent", SPINNER[this.frame % SPINNER.length]!);
    }
  }

  private glyph(r: Row): string {
    const t = this.theme;
    switch (r.status) {
      case "finished":
        return t.fg("success", "✓");
      case "failed":
        return t.fg("error", "✗");
      case "skipped":
        return t.fg("faint", "⊘");
      case "reused":
        return t.fg("faint", "↺");
      default:
        return t.fg("accent", SPINNER[this.frame % SPINNER.length]!);
    }
  }
}
