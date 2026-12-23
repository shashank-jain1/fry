/** Phase 12's switches. Each can be compared with and without (`fry eval run --quality`). */
export interface QualitySettings {
  /** The line under a reply that says what was checked. On unless false. */
  proof?: boolean;
  /** Send work back when nothing shows that it works, or a check fails and the reply does not say so. */
  sendBack?: boolean;
  /** Run the type checker or a syntax check after changes and tell the model what is new. */
  checks?: boolean;
  /** Tell the model when it goes in circles, then ask the oracle, then you. */
  stuck?: boolean;
  /** A reviewer with an empty context looks at large changes. `true`: over 150 lines or 5 files. */
  review?: boolean | { lines?: number; files?: number };
  /** Run the project's formatter on changed files at the end of a turn. */
  format?: boolean;
  /** Tell the model the project's commands. */
  commands?: boolean;
  /** Short skills for bugs, features, renames and upgrades. */
  habits?: boolean;
  /** Work differently with small models. "off", or name the kind. */
  profile?: "auto" | "strong" | "small" | "off";
}

export type QualityName = keyof QualitySettings;
export const QUALITY_NAMES: readonly QualityName[] = ["proof", "sendBack", "checks", "stuck", "review", "format", "commands", "habits", "profile"];

/** What is on without being asked for. Set by measurement: see docs/phases/phase-12-better-code.md §14. */
export const DEFAULT_QUALITY: QualitySettings = { proof: true, sendBack: false, checks: false, stuck: false, review: false, format: false, commands: false, habits: false, profile: "off" };

/** "sendBack,checks", "all" or "none" → settings; "review:40" looks at changes over 40 lines. Throws on an unknown name. */
export function parseQuality(text: string): QualitySettings {
  const all = text.trim() === "all";
  const wanted = new Set(all ? QUALITY_NAMES : text.split(",").map((s) => s.trim()).filter((s) => s && s !== "none"));
  const lines = [...wanted].map((w) => /^review:(\d+)$/.exec(w)).find((m) => m);
  if (lines) wanted.delete(lines[0]);
  for (const w of wanted) if (!QUALITY_NAMES.includes(w as QualityName)) throw new Error(`Unknown quality setting "${w}". They are: ${QUALITY_NAMES.join(", ")}, all, none.`);
  const on = (n: QualityName) => wanted.has(n);
  return { proof: true, sendBack: on("sendBack"), checks: on("checks"), stuck: on("stuck"), review: lines ? { lines: Number(lines[1]) } : on("review"), format: on("format"), commands: on("commands"), habits: on("habits"), profile: on("profile") ? "auto" : "off" };
}
