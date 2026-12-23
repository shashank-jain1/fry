import { visibleEvents } from "../context/view.js";
import type { LoggedEvent } from "../events.js";
import { answerText, type Question, type QuestionAnswer } from "../tools/ask-user.js";
import { type ProofCheck, type ProofFile, proofLine, type TurnProof } from "./proof.js";

/**
 * The receipt of a piece of work (Phase 16 §1 A): what was asked, what changed, what was checked, what
 * was done on the screen and what was seen there, what was assumed, what the user was asked, and the cost.
 * Written by code from the log. The model has no say in it, and nothing here comes from its reply.
 */
export interface Receipt {
  asked: string[];
  proof?: TurnProof;
  apps: { app: string; did: string[]; saw: string[]; failed: number }[];
  assumed: { question: string; assumed: string }[];
  answers: { question: string; answer: string }[];
  /** How often the user was asked for leave, and said yes or no. */
  allowed: number;
  refused: number;
  models: string[];
  steps: number;
  ms: number;
  cost: number;
}

/** Tools whose record is kept for the receipt, also when an agent called them. */
export const ON_RECEIPT: ReadonlySet<string> = new Set(["live_act", "live_routine", "ask_user"]);

/** What the user typed, without the files and notes Fry put behind it. */
const typed = (text: string): string => {
  const added = text.search(/\n\n<(?:file path="|command-expansion name="|hook-context>|assumption-rejected>|untrusted)/);
  return (added < 0 ? text : text.slice(0, added)).trim();
};

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

function turnsOf(events: readonly LoggedEvent[]): LoggedEvent[][] {
  const turns: LoggedEvent[][] = [];
  let now: LoggedEvent[] | undefined;
  for (const e of visibleEvents(events)) {
    if (!now && e.type === "user.message") turns.push((now = []));
    now?.push(e);
    if (e.type === "turn.ended") now = undefined;
  }
  return turns;
}

/** One of the tools a receipt is about, run by Fry for its own model or for an agent. */
function ownTool(e: LoggedEvent): { details: Record<string, unknown>; failed: boolean; screen: boolean } | undefined {
  const [name, details, failed] = e.type === "tool.result" ? [e.name, e.details, e.isError] : e.type === "agent.tool" && e.fry ? [e.fry.name, e.fry.details, e.status === "failed"] : [];
  if (!name || !details || !ON_RECEIPT.has(name)) return undefined;
  return { details, failed: failed === true, screen: name !== "ask_user" && details.app !== undefined };
}

const onScreen = (e: LoggedEvent): boolean => ownTool(e)?.screen === true;
const changed = (turn: readonly LoggedEvent[]): boolean => turn.some((e) => (e.type === "turn.proof" && e.proof.files.length > 0) || onScreen(e));

/** Two turns' records as one. A check is stale once code changed in a later turn. */
export function joinProofs(proofs: readonly TurnProof[]): TurnProof | undefined {
  const [first, ...rest] = proofs;
  if (!first) return undefined;
  const files = new Map<string, ProofFile>(first.files.map((f) => [f.path, { ...f }]));
  let checks: ProofCheck[] = [...first.checks];
  let out: TurnProof = first;
  for (const p of rest) {
    for (const f of p.files) {
      const was = files.get(f.path);
      if (was?.status === "added" && f.status === "deleted") files.delete(f.path);
      else files.set(f.path, was ? { path: f.path, status: was.status === "added" ? "added" : f.status, added: was.added + f.added, removed: was.removed + f.removed } : { ...f });
    }
    const code = p.verdict !== "no-code";
    checks = [...checks.filter((c) => !p.checks.some((n) => n.command === c.command)).map((c) => (code ? { ...c, stale: true } : c)), ...p.checks];
    const { problems: _p, ...kept } = code || out.verdict === "no-code" ? p : out;
    out = {
      ...kept,
      ...(p.problems && code ? { problems: p.problems } : {}),
      weakened: [...(out.weakened ?? []), ...(p.weakened ?? [])],
      sentBack: (out.sentBack ?? 0) + (p.sentBack ?? 0),
    };
  }
  const list = [...files.values()];
  return { ...out, files: list, checks, added: list.reduce((n, f) => n + f.added, 0), removed: list.reduce((n, f) => n + f.removed, 0) };
}

/** The last piece of work that changed something, or all of the session. Undefined when nothing was changed. */
export function receiptOf(events: readonly LoggedEvent[], opts: { all?: boolean } = {}): Receipt | undefined {
  const all = turnsOf(events);
  const last = all.findLast(changed);
  if (!last) return undefined;
  const turns = opts.all ? all : [last];
  const r: Receipt = { asked: [], apps: [], assumed: [], answers: [], allowed: 0, refused: 0, models: [], steps: 0, ms: 0, cost: 0 };
  const proofs: TurnProof[] = [];
  for (const turn of turns) {
    r.ms += Math.max(0, turn.at(-1)!.ts - turn[0]!.ts);
    for (const e of turn) {
      switch (e.type) {
        case "user.message": {
          const text = typed(e.text);
          if (text) r.asked.push(text);
          break;
        }
        case "assistant.message":
          r.steps++;
          r.cost += e.usage.cost;
          if (!r.models.includes(e.model)) r.models.push(e.model);
          break;
        case "turn.proof":
          if (e.proof.files.length > 0) proofs.push(e.proof);
          break;
        case "permission.decided":
          if (e.by === "user") r[e.decision === "allow" ? "allowed" : "refused"]++;
          break;
        case "agent.tool":
        case "tool.result": {
          const own = ownTool(e);
          if (!own) break;
          const d = own.details;
          if (own.screen) {
            const app = String(d.app);
            let one = r.apps.find((a) => a.app === app);
            if (!one) r.apps.push((one = { app, did: [], saw: [], failed: 0 }));
            one.did.push(...strings(d.did));
            const saw = strings(d.saw);
            if (saw.length > 0) one.saw = saw;
            if (own.failed) one.failed++;
          } else if (typeof d.assumed === "string") r.assumed.push({ question: String(d.question ?? ""), assumed: d.assumed });
          else if (Array.isArray(d.questions) && Array.isArray(d.answers)) {
            const answers = d.answers as (QuestionAnswer | undefined)[];
            for (const [i, q] of (d.questions as Question[]).entries()) r.answers.push({ question: q.question, answer: answerText(q, answers[i]) });
          }
          break;
        }
      }
    }
  }
  r.apps = r.apps.filter((a) => a.did.length > 0 || a.failed > 0);
  const proof = joinProofs(proofs);
  if (proof) r.proof = proof;
  return r;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const oneLine = (t: string, max = 200) => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
const took = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);
const LETTER = { added: "A", modified: "M", deleted: "D" } as const;

const checkText = (c: ProofCheck): string => {
  const counts = [c.passed !== undefined ? `${c.passed} passed` : "", c.failed ? `${c.failed} failed` : ""].filter(Boolean).join(", ");
  return `${counts ? `  (${counts})` : ""}${c.stale ? "  — before the last change" : ""}${c.by === "fry" ? "  — run by Fry" : ""}`;
};
const mark = (c: ProofCheck) => (c.ok === undefined ? "?" : c.ok ? "✓" : "✗");
const verdict = (r: Receipt) => (r.proof ? (proofLine(r.proof)?.text.split(" · ")[0] ?? "No code changed.") : "No file was changed.");
const permission = (r: Receipt) => [r.allowed ? `you allowed ${r.allowed}` : "", r.refused ? `you refused ${r.refused}` : ""].filter(Boolean).join(", ");
// How often an agent asks its model cannot be seen from here.
const requests = (r: Receipt) => (r.models.some((m) => m.startsWith("agent/")) ? "" : ` · ${plural(r.steps, "request")}`);
const costText = (r: Receipt) => `${r.models.join(", ") || "no model"}${requests(r)} · ${took(r.ms)}${r.cost > 0 ? ` · $${r.cost.toFixed(r.cost < 1 ? 4 : 2)}` : ""}`;

/** `/receipt`, as plain text. */
export function receiptText(r: Receipt | undefined): string {
  if (!r) return "Nothing in this session has changed a file or used an app yet.";
  const out = [verdict(r), "", "Asked", ...r.asked.map((a) => `  ${oneLine(a)}`)];
  const p = r.proof;
  if (p) {
    out.push("", "Files", ...p.files.slice(0, 40).map((f) => `  ${LETTER[f.status]} ${f.path}  +${f.added} −${f.removed}`));
    if (p.files.length > 40) out.push(`  … and ${p.files.length - 40} more`);
    out.push("", "Checks", ...(p.checks.length ? p.checks.map((c) => `  ${mark(c)} ${oneLine(c.command, 100)}${checkText(c)}`) : ["  none ran"]));
    for (const w of p.weakened ?? []) out.push(`  ⚠ ${w.path}: ${w.what}`);
    if (p.problems) out.push(`  ✗ ${plural(p.problems, "new problem")} from the quick checks`);
  }
  if (r.apps.length > 0) out.push("", "On the screen");
  for (const a of r.apps) {
    out.push(`  ${a.app}: ${plural(a.did.length, "step")} done${a.failed ? `, ${plural(a.failed, "time")} it did not go as meant` : ""}`);
    for (const d of a.did.slice(-12)) out.push(`    · ${d}`);
    if (a.saw.length > 0) out.push(`    then seen: ${a.saw.join("; ")}`);
  }
  if (r.assumed.length > 0) out.push("", "Assumed", ...r.assumed.map((a) => `  ${a.assumed}${a.question ? `  (${oneLine(a.question, 100)})` : ""}`));
  if (r.answers.length > 0) out.push("", "You decided", ...r.answers.map((a) => `  ${oneLine(a.question, 100)} → ${oneLine(a.answer, 100)}`));
  if (permission(r)) out.push("", `Asked for leave: ${permission(r)}.`);
  if (p?.sentBack) out.push("", p.sentBack === 1 ? "Fry sent the work back once." : `Fry sent the work back ${p.sentBack} times.`);
  out.push("", costText(r));
  return out.join("\n");
}

/** Text that cannot end the code span or the line it is put in. */
const code = (t: string) => `\`${oneLine(t, 160).replaceAll("`", "'")}\``;
/** Words from an app or a person, so that they stay words. */
const words = (t: string) => oneLine(t).replace(/([\\`*_[\]<>#|@])/g, "\\$1");

/**
 * The same for a pull request. Folders are shown from the project's root as they are in the record; what was
 * typed into apps, the user's answers and the cost stay out, since others will read it.
 */
export function receiptMarkdown(r: Receipt | undefined): string {
  if (!r) return "Nothing in this session has changed a file or used an app yet.\n";
  const out = ["### How this was checked", "", `**${verdict(r)}**`, ""];
  const p = r.proof;
  if (p) {
    if (p.checks.length > 0) out.push("| | Check | Result |", "|---|---|---|");
    for (const c of p.checks) out.push(`| ${mark(c)} | ${code(c.command).replaceAll("|", "\\|")} | ${checkText(c).replace(/^\s*(?:— )?/, "").replaceAll("  ", " ") || (c.ok === undefined ? "not clear" : c.ok ? "passed" : "failed")} |`);
    if (p.checks.length > 0) out.push("");
    for (const w of p.weakened ?? []) out.push(`- ⚠ Test changed: ${code(w.path)}: ${words(w.what)}`);
    if (p.problems) out.push(`- ✗ ${plural(p.problems, "new problem")} from the quick checks`);
    out.push(`<details><summary>${plural(p.files.length, "file")}, +${p.added} −${p.removed}</summary>`, "", ...p.files.map((f) => `- ${LETTER[f.status]} ${code(f.path)} +${f.added} −${f.removed}`), "", "</details>", "");
  }
  for (const a of r.apps) out.push(`- Used in the app ${words(a.app)}: ${plural(a.did.length, "step")}${a.failed ? `, ${a.failed} did not go as meant` : ""}${a.saw.length > 0 ? `. Then seen: ${a.saw.map(words).join("; ")}` : ""}`);
  if (r.assumed.length > 0) out.push("", "Assumed:", "", ...r.assumed.map((a) => `- ${words(a.assumed)}${a.question ? ` (${words(a.question)})` : ""}`));
  out.push("", "<sub>Written by Fry from its own record of what ran, not by the model.</sub>", "");
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
