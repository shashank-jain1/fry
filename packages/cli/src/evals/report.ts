import type { AttemptResult } from "./run.js";

/** One row of the report: a runner and model within one run (Phase 6 §3.2). */
export interface ReportRow {
  runId: string;
  label?: string;
  runner: string;
  model: string;
  attempted: number;
  solved: number;
  /** All tokens (input, output, cache) spent on the run, divided by solved tasks. */
  tokensPerSolved?: number;
  costPerSolved?: number;
  medianMs: number;
  /** Attempts whose reply said done when it was not. */
  falseDone?: number;
  /** Attempts after which the project's own tests failed. */
  brokeTests?: number;
  /** Lines changed by solved attempts, as a multiple of the reference solution's. */
  sizeRatio?: number;
  /** The lowest and highest share solved in one round over all tasks; with several rounds only. */
  spread?: [number, number];
  /** Solved and attempted, for each kind of task. */
  groups?: Record<string, [number, number]>;
  quality?: string;
  taskSetVersion: string;
  fryVersion: string;
  ts: number;
}

const total = (r: AttemptResult) => r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

export function summarise(results: readonly AttemptResult[]): ReportRow[] {
  const groups = new Map<string, AttemptResult[]>();
  for (const r of results) {
    const key = `${r.runId}\u0000${r.runner}\u0000${r.model}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].map((g) => {
    const first = g[0]!;
    const solved = g.filter((r) => r.passed).length;
    const tokens = g.reduce((n, r) => n + total(r), 0);
    const cost = g.reduce((n, r) => n + r.cost, 0);
    const rounds = [...new Set(g.map((r) => r.attempt))].map((n) => g.filter((r) => r.attempt === n)).filter((round) => round.length === new Set(g.map((r) => r.task)).size);
    const shares = rounds.map((round) => round.filter((r) => r.passed).length / round.length);
    const sized = g.filter((r) => r.passed && r.linesChanged !== undefined && r.solutionLines);
    const groups: Record<string, [number, number]> = {};
    for (const r of g) {
      if (!r.group) continue;
      const [ok, n] = groups[r.group] ?? [0, 0];
      groups[r.group] = [ok + (r.passed ? 1 : 0), n + 1];
    }
    return {
      runId: first.runId,
      ...(first.quality ? { quality: first.quality } : {}),
      ...(g.some((r) => r.falseDone !== undefined) ? { falseDone: g.filter((r) => r.falseDone).length } : {}),
      ...(g.some((r) => r.testsPass !== undefined) ? { brokeTests: g.filter((r) => r.testsPass === false).length } : {}),
      ...(sized.length > 0 ? { sizeRatio: sized.reduce((n, r) => n + r.linesChanged!, 0) / sized.reduce((n, r) => n + r.solutionLines!, 0) } : {}),
      ...(shares.length > 1 ? { spread: [Math.min(...shares), Math.max(...shares)] as [number, number] } : {}),
      ...(Object.keys(groups).length > 0 ? { groups } : {}),
      ...(first.label ? { label: first.label } : {}),
      runner: first.runner,
      model: first.model,
      attempted: g.length,
      solved,
      ...(solved > 0 ? { tokensPerSolved: Math.round(tokens / solved), costPerSolved: cost / solved } : {}),
      medianMs: median(g.map((r) => r.durationMs)),
      taskSetVersion: first.taskSetVersion,
      fryVersion: first.fryVersion,
      ts: Math.min(...g.map((r) => r.ts)),
    };
  });
}

/** Tasks that passed in `before` and fail in `after`, per runner and model. */
export function regressions(results: readonly AttemptResult[], before: string, after: string): { runner: string; model: string; task: string }[] {
  const passed = (runId: string) => {
    const map = new Map<string, boolean>();
    for (const r of results.filter((x) => x.runId === runId)) {
      const key = `${r.runner}\u0000${r.model}\u0000${r.task}`;
      map.set(key, (map.get(key) ?? false) || r.passed);
    }
    return map;
  };
  const a = passed(before);
  const b = passed(after);
  const out: { runner: string; model: string; task: string }[] = [];
  for (const [key, ok] of a) {
    if (!ok || b.get(key) !== false) continue;
    const [runner, model, task] = key.split("\u0000") as [string, string, string];
    out.push({ runner, model, task });
  }
  return out;
}

function compact(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

export function formatReport(rows: readonly ReportRow[]): string {
  if (rows.length === 0) return "No eval results yet. Run `fry eval run`.";
  const head = ["run", "runner", "model", "solved", "false done", "broke tests", "lines", "tokens/solved", "$/solved", "median time"];
  const body = rows.map((r) => [
    `${r.runId.replace(/^eval_/, "")}${r.label ? ` (${r.label})` : ""}`,
    r.runner,
    r.model,
    `${r.solved}/${r.attempted}${r.spread ? ` (${Math.round(r.spread[0] * 100)}–${Math.round(r.spread[1] * 100)}% a round)` : ""}`,
    r.falseDone !== undefined ? String(r.falseDone) : "—",
    r.brokeTests !== undefined ? String(r.brokeTests) : "—",
    r.sizeRatio !== undefined ? `×${r.sizeRatio.toFixed(1)}` : "—",
    r.tokensPerSolved !== undefined ? compact(r.tokensPerSolved) : "—",
    r.costPerSolved !== undefined ? `$${r.costPerSolved.toFixed(4)}` : "—",
    `${Math.round(r.medianMs / 1000)}s`,
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [line(head), line(widths.map((w) => "─".repeat(w))), ...body.map(line)].join("\n");
}
