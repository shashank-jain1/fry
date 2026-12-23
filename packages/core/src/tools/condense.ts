import type { Spill } from "./spill.js";

/** A line that says something went wrong, as test runners, compilers and shells write it. */
const TROUBLE = /^\s*(?:✗|✖|×|●|not ok\b|FAIL|E  |---- .* ----|>\s*\d+ \|)|\b(?:FAILED|FAILURES?|AssertionError|Traceback|panicked|Segmentation fault)\b|\b(?:\w*Error|\w*Exception|error(?:\[\w+\])?|fatal)\b\s*(?:TS\d+|\[|:|\()|\bERR! |:\d+:\d+:? (?:error|fatal)/;
/** Counts and names that only look like trouble. */
const CALM = /\b0 (?:errors?|failed|failures?|failing)\b|\bfail(?:ed|ures?)?[ :]+0\b|^\s*(?:✓|✔|√|ok \d|PASS\b)/i;

/** Lines kept around a line about trouble: what it was doing, then what it found. */
const BEFORE = 2;
const AFTER = 14;

/**
 * Cut long command output. Where the head and the tail would hide what went wrong, the parts
 * about failures are kept in the middle; the whole text is in a file either way (Phase 13 §7).
 */
export function fitOutput(spill: Spill, text: string, limit: number, name: string): { text: string; path?: string; cut: boolean } {
  if (text.length <= limit) return { text, cut: false };
  const headTo = lineEnd(text, Math.floor(limit * 0.15));
  const tailFrom = lineEnd(text, text.length - Math.floor(limit * 0.3));
  const middle = headTo < tailFrom ? trouble(text.slice(headTo, tailFrom), Math.floor(limit * 0.5)) : undefined;
  if (!middle) return spill.fit(text, limit, name);
  const path = spill.save(text, name);
  const note = `[… ${tailFrom - headTo - middle.text.length} characters omitted; below are the parts about failures${middle.more ? ", the first ones" : ""}. Full output: ${path} — read or grep it for the rest.]`;
  return { text: `${text.slice(0, headTo).trimEnd()}\n\n${note}\n\n${middle.text}\n\n[… the end of the output]\n\n${text.slice(tailFrom)}`, path, cut: true };
}

/** The first line break at or after `at`, or `at` itself in one very long line. */
function lineEnd(text: string, at: number): number {
  const next = text.indexOf("\n", at);
  return next === -1 || next - at > 2000 ? at : next + 1;
}

/** The parts about failures, in order, within `room` characters. Undefined when there are none. */
function trouble(text: string, room: number): { text: string; more: boolean } | undefined {
  const lines = text.split("\n");
  const parts: string[] = [];
  let used = 0;
  let to = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // A line this long is data, not a message.
    if (line.length > 2000 || !TROUBLE.test(line) || CALM.test(line)) continue;
    const from = Math.max(to, i - BEFORE);
    const end = Math.min(lines.length, i + 1 + AFTER);
    if (end <= to) continue;
    const part = lines.slice(from, end).join("\n").slice(0, 3000);
    if (used + part.length > room) return parts.length > 0 ? { text: parts.join("\n"), more: true } : { text: part.slice(0, room), more: true };
    parts.push(from > to && parts.length > 0 ? `⋮\n${part}` : part);
    used += part.length + 3;
    to = end;
  }
  return parts.length > 0 ? { text: parts.join("\n"), more: false } : undefined;
}
