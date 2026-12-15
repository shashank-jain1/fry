import type { WorkflowEvent, WorkflowResult } from "@fry/core";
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
  private cache?: { width: number; lines: string[] };

  constructor(private readonly theme: Theme) {}

  start(name: string): void {
    this.name = name;
    this.rows = [];
    this.cost = 0;
    this.active = true;
    this.invalidate();
  }

  get running(): boolean {
    return this.active;
  }

  apply(event: WorkflowEvent): void {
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
    if (!this.active || !this.rows.some((r) => r.status === "started" || r.status === "running")) return false;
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
