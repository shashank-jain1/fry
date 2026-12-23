import type { HelperEnd, HelperEvidence, HelperView } from "./types.js";

/** What the model reads when a helper ends: what it says, then what Fry saw. */
export function renderHelperEnd(id: string, agent: string, end: HelperEnd): string {
  const lines = [end.report.trim() || "(It gave no answer.)"];
  const seen = seenByFry(id, end);
  if (seen.length > 0) lines.push("", "What Fry saw (the text above is the helper's own account; this is not):", ...seen.map((l) => `- ${l}`));
  return `<helper id="${id}" agent="${agent}" status="${end.status}">\n${lines.join("\n")}\n</helper>`;
}

export function seenByFry(id: string, end: HelperEnd): string[] {
  const out: string[] = [];
  if (end.changes?.length) out.push(`${end.inFolder ? "Changed, and now in the project" : "Changed in its own copy only, NOT in the project"}: ${filesLine(end)}`);
  if (end.beyond?.length) out.push(`Beyond the files it was given: ${end.beyond.slice(0, 8).join(", ")}`);
  for (const e of end.evidence ?? []) out.push(evidenceLine(e));
  if (end.newer && end.inFolder) out.push("The project changed after these checks ran: run them again before you call it done.");
  if (end.why) out.push(end.why);
  if (end.open?.length) out.push(`Left on its list: ${end.open.join("; ")}`);
  if (end.kept) out.push(`Its work is kept on the branch ${end.kept.branch}. task_send to ${id} lets it go on from there.`);
  return out;
}

export function filesLine(end: Pick<HelperEnd, "changes">, max = 8): string {
  const files = end.changes ?? [];
  const shown = files.slice(0, max).map((f) => `${f.path} ${f.status === "deleted" ? "(deleted)" : `+${f.added} −${f.removed}`}`);
  return `${shown.join(", ")}${files.length > max ? `, and ${files.length - max} more` : ""}`;
}

export function evidenceLine(e: HelperEvidence): string {
  if (e.passed) return `\`${e.command}\` passed`;
  if (e.passed === undefined) return `\`${e.command}\` did not run to an end`;
  return `\`${e.command}\` failed${e.before ? ", as it did before the helper changed anything" : ""}${e.tail ? `:\n${e.tail}` : ""}`;
}

const MARKS: Record<HelperView["status"], string> = { waiting: "○", running: "●", checking: "●", done: "✓", partly: "◐", failed: "✗", stopped: "■", unfinished: "◌" };

export function helperMark(h: HelperView): string {
  return h.asking ? "◐" : MARKS[h.status];
}

/** What a helper is doing, or how it ended, in a few words. */
export function helperNow(h: HelperView): string {
  if (h.asking) return `asks: ${h.asking}`;
  if (h.stuck && h.status === "running") return "no sign of life for a while";
  switch (h.status) {
    case "waiting":
      return h.waitingFor ? `waits: ${h.waitingFor}` : "waits";
    case "running":
      return h.doing ?? "thinks";
    case "checking":
      return h.doing ?? "its work is being checked";
    case "unfinished":
      return "Fry was closed while it worked";
    default: {
      const end = h.end;
      if (!end) return h.status;
      if (end.changes?.length) return `${end.changes.length} file${end.changes.length === 1 ? "" : "s"} ${end.inFolder ? "brought in" : "not brought in"}`;
      return h.status === "done" ? "answered" : (end.why ?? h.status);
    }
  }
}

export function helperTime(h: HelperView, now = Date.now()): string {
  const s = Math.max(0, Math.round(((h.endedAt ?? now) - h.startedAt) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} m ${s % 60} s`;
}

export function helperCost(h: HelperView): string {
  return h.cost > 0 ? `$${h.cost < 0.01 ? h.cost.toFixed(3) : h.cost.toFixed(2)}` : "";
}

/** One line for each, for places that show plain text. */
export function helperRows(list: readonly HelperView[], now = Date.now()): string[] {
  return list.map((h) =>
    [`${helperMark(h)} ${h.id}`, h.agent, h.description, h.ownCopy && !h.endedAt ? "own copy" : "", h.status === "waiting" || h.status === "unfinished" ? "" : helperTime(h, now), helperCost(h), helperNow(h)].filter(Boolean).join(" · "),
  );
}
