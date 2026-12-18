import type { LoggedEvent } from "@fry/core";

/**
 * `fry live stats` (Phase 8 §14.5): how live control went, read back from the session log.
 * The data for tuning speed; nothing here changes behaviour.
 */
export interface LiveStats {
  sessions: number;
  looks: number;
  /** Looks that asked for pixels (a frame or the grid). */
  pixelLooks: number;
  batches: number;
  /** Actions asked for, and actions done. */
  actionsAsked: number;
  actionsDone: number;
  /** Actions on references from the tree, against clicks at coordinates. */
  treeActions: number;
  pixelActions: number;
  /** Batches that stopped on a failed step or an unmet expectation. */
  failedBatches: number;
  unmetExpectations: number;
  /** Batches stopped because the user took over or the screen locked. */
  takeovers: number;
  /** Batches stopped because the turn was interrupted (Esc, a spoken correction). */
  interrupted: number;
  /** Batches the user was asked about (gates, or every batch in ask mode), and how many were allowed. */
  gatesAsked: number;
  gatesAllowed: number;
  /** Milliseconds spent running batches. */
  batchMs: number;
  /** Milliseconds from a user message to the first batch that followed it, per message. */
  firstActionMs: number[];
}

const LIVE = new Set(["live_apps", "live_look", "live_act"]);

/** Statistics over the events of one or more sessions. */
export function liveStats(sessions: LoggedEvent[][]): LiveStats {
  const s: LiveStats = { sessions: 0, looks: 0, pixelLooks: 0, batches: 0, actionsAsked: 0, actionsDone: 0, treeActions: 0, pixelActions: 0, failedBatches: 0, unmetExpectations: 0, takeovers: 0, interrupted: 0, gatesAsked: 0, gatesAllowed: 0, batchMs: 0, firstActionMs: [] };
  for (const events of sessions) {
    const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
    let used = false;
    let messageAt: number | undefined;
    for (const e of events) {
      if (e.type === "user.message") messageAt = e.ts;
      else if (e.type === "assistant.message") {
        for (const p of e.parts) {
          if (p.type !== "toolCall" || !LIVE.has(p.name)) continue;
          calls.set(p.id, { name: p.name, args: p.args });
          if (p.name === "live_act" && messageAt !== undefined) {
            s.firstActionMs.push(e.ts - messageAt);
            messageAt = undefined;
          }
        }
      } else if (e.type === "permission.decided" && calls.get(e.callId)?.name === "live_act" && e.by === "user") {
        s.gatesAsked++;
        if (e.decision === "allow") s.gatesAllowed++;
      } else if (e.type === "tool.result" && calls.has(e.callId)) {
        used = true;
        const call = calls.get(e.callId)!;
        if (call.name === "live_look") {
          s.looks++;
          if (call.args.pixels || call.args.grid) s.pixelLooks++;
        } else if (call.name === "live_act") {
          s.batches++;
          s.batchMs += e.durationMs;
          const actions = Array.isArray(call.args.actions) ? (call.args.actions as { do?: string }[]) : [];
          s.actionsAsked += actions.length;
          for (const a of actions) {
            if (a.do === "click_at") s.pixelActions++;
            else if (a.do !== "wait") s.treeActions++;
          }
          const done = typeof e.details?.done === "number" ? e.details.done : 0;
          s.actionsDone += done;
          const text = e.content;
          if (/not run: paused, (you used the mouse or keyboard|the screen locked)/.test(text)) s.takeovers++;
          else if (/not run: interrupted/.test(text)) s.interrupted++;
          else if (e.isError) s.failedBatches++;
          s.unmetExpectations += (text.match(/; expected .* which is not so/g) ?? []).length;
        }
      }
    }
    if (used) s.sessions++;
  }
  return s;
}

const pct = (a: number, b: number) => (b > 0 ? `${Math.round((100 * a) / b)}%` : "—");
const median = (xs: number[]) => {
  if (xs.length === 0) return undefined;
  const v = [...xs].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)]!;
};
const secs = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`);

/** The stats as lines for the terminal. */
export function formatLiveStats(s: LiveStats): string[] {
  if (s.sessions === 0) return ["No live control in the sessions read. Run `fry live --apps …` first."];
  const perMinute = s.batchMs > 0 ? Math.round((s.actionsDone * 60_000) / s.batchMs) : 0;
  const first = median(s.firstActionMs);
  return [
    `Fry Live in ${s.sessions} session${s.sessions === 1 ? "" : "s"}:`,
    `  batches          ${s.batches}, ${s.batches ? (s.actionsAsked / s.batches).toFixed(1) : 0} actions each on average`,
    `  actions          ${s.actionsDone} done of ${s.actionsAsked} asked, ${perMinute} a minute while acting (${secs(s.batchMs)} in batches)`,
    `  from the tree    ${pct(s.treeActions, s.treeActions + s.pixelActions)} of actions; ${s.pixelActions} at coordinates; ${s.pixelLooks} of ${s.looks} looks with pixels`,
    `  to first action  ${first !== undefined ? `${secs(first)} (median, from your message to the first batch)` : "—"}`,
    `  stopped          ${s.failedBatches} failed (${s.unmetExpectations} unmet expectations), ${s.takeovers} by taking over, ${s.interrupted} interrupted`,
    `  asked first      ${s.gatesAsked} batch${s.gatesAsked === 1 ? "" : "es"}, ${s.gatesAllowed} allowed`,
  ];
}
