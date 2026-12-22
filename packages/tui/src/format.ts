import { homedir } from "node:os";
import { sep } from "node:path";

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

export function formatPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`;
}

export function shortenPath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

export function relativeTime(ts: number, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** Drop the provider prefix for compact display: "anthropic/claude-sonnet-5-5" → "claude-sonnet-5-5". */
/**
 * A model id as people say it: claude-opus-5-5 → Opus 5.5, claude-haiku-4-5-20251001 →
 * Haiku 4.5, gemini-3.8-flash → Gemini 3.8 Flash. Unknown shapes come back unchanged.
 */
const ACRONYMS = new Set(["gpt", "glm", "oss", "ai", "vl", "xl", "qwq", "llm", "moe"]);

export function prettyModel(id: string): string {
  const base = id.split("/").pop() ?? id;
  const words = base
    .replace(/\[.*?\]$/, "")
    .replace(/^claude-/, "")
    .replace(/-\d{8}$/, "")
    .split(/[-_]/)
    .filter(Boolean);
  if (words.length === 0) return id;
  const out: string[] = [];
  for (const w of words) {
    const prev = out.at(-1);
    // Version digits split by dashes (5-5) join with a dot.
    if (/^\d+$/.test(w) && prev && /\d$/.test(prev) && w.length <= 2) out[out.length - 1] = `${prev}.${w}`;
    else out.push(/^\d/.test(w) ? w : ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1));
  }
  return out.join(" ");
}

export function modelLabel(ref: string): string {
  const slash = ref.indexOf("/");
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}
