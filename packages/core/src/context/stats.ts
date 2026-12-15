import type { EventOf, LoggedEvent } from "../events.js";
import { promptTokens, type Usage } from "../provider.js";

export interface StepStat {
  step: number;
  model: string;
  prompt: number;
  cacheShare: number;
  output: number;
  cost: number;
  firstTokenMs?: number;
  durationMs: number;
  tools: { name: string; durationMs: number; isError: boolean }[];
}

/** One row per model call, with the tools it called. */
export function stepStats(events: readonly LoggedEvent[]): StepStat[] {
  const results = new Map<string, EventOf<"tool.result">>();
  for (const e of events) if (e.type === "tool.result") results.set(e.callId, e);
  const rows: StepStat[] = [];
  for (const e of events) {
    if (e.type !== "assistant.message") continue;
    const prompt = promptTokens(e.usage);
    rows.push({
      step: rows.length + 1,
      model: e.model,
      prompt,
      cacheShare: prompt > 0 ? e.usage.cacheRead / prompt : 0,
      output: e.usage.output,
      cost: e.usage.cost,
      ...(e.firstTokenMs !== undefined ? { firstTokenMs: e.firstTokenMs } : {}),
      durationMs: e.durationMs,
      tools: e.parts.flatMap((p) => {
        if (p.type !== "toolCall") return [];
        const r = results.get(p.id);
        return [{ name: p.name, durationMs: r?.durationMs ?? 0, isError: r?.isError ?? true }];
      }),
    });
  }
  return rows;
}

/** Usage spent outside model replies: summaries, handoffs and subagents. */
export function sideUsage(events: readonly LoggedEvent[]): Usage[] {
  const out: Usage[] = [];
  for (const e of events) {
    if (e.type === "context.compacted" || e.type === "context.handoff") out.push(e.usage);
    if (e.type === "tool.result" && e.name === "task" && e.details?.usage) out.push(e.details.usage as Usage);
  }
  return out;
}
