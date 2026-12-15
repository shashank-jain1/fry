export interface DiffLine {
  kind: "context" | "add" | "del";
  /** Line number in the old file (context and deletions). */
  oldNo?: number;
  /** Line number in the new file (context and additions). */
  newNo?: number;
  text: string;
}

export interface Diff {
  hunks: DiffLine[][];
  added: number;
  removed: number;
}

const MAX_CELLS = 4_000_000;

/**
 * Line diff with a few lines of context around each change. Common leading and trailing
 * lines are trimmed first, so the usual small edit to a large file costs almost nothing.
 */
export function diffLines(oldText: string, newText: string, context = 2): Diff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: DiffLine[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: "context", oldNo: i + 1, newNo: i + 1, text: a[i]! });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  for (const op of middle(midA, midB)) {
    if (op.kind === "del") ops.push({ kind: "del", oldNo: start + op.i + 1, text: op.text });
    else if (op.kind === "add") ops.push({ kind: "add", newNo: start + op.j + 1, text: op.text });
    else ops.push({ kind: "context", oldNo: start + op.i + 1, newNo: start + op.j + 1, text: op.text });
  }
  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ kind: "context", oldNo: endA + k + 1, newNo: endB + k + 1, text: a[endA + k]! });
  }

  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === "add") added++;
    else if (op.kind === "del") removed++;
  }
  return { hunks: toHunks(ops, context), added, removed };
}

type Op = { kind: "context" | "add" | "del"; i: number; j: number; text: string };

function middle(a: string[], b: string[]): Op[] {
  if (a.length === 0) return b.map((text, j) => ({ kind: "add", i: 0, j, text }));
  if (b.length === 0) return a.map((text, i) => ({ kind: "del", i, j: 0, text }));
  if (a.length * b.length > MAX_CELLS) {
    return [...a.map((text, i): Op => ({ kind: "del", i, j: 0, text })), ...b.map((text, j): Op => ({ kind: "add", i: 0, j, text }))];
  }
  // Longest common subsequence, then walk it.
  const n = a.length;
  const m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: "context", i, j, text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      out.push({ kind: "del", i, j, text: a[i]! });
      i++;
    } else {
      out.push({ kind: "add", i, j, text: b[j]! });
      j++;
    }
  }
  while (i < n) out.push({ kind: "del", i, j, text: a[i++]! });
  while (j < m) out.push({ kind: "add", i, j, text: b[j++]! });
  return out;
}

function toHunks(ops: DiffLine[], context: number): DiffLine[][] {
  const changed = ops.map((op) => op.kind !== "context");
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let k = 0; k < ops.length; k++) {
    if (!changed[k]) continue;
    for (let d = Math.max(0, k - context); d <= Math.min(ops.length - 1, k + context); d++) keep[d] = true;
  }
  const hunks: DiffLine[][] = [];
  let current: DiffLine[] | undefined;
  for (let k = 0; k < ops.length; k++) {
    if (keep[k]) {
      current ??= [];
      current.push(ops[k]!);
    } else if (current) {
      hunks.push(current);
      current = undefined;
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A diff trimmed for storage in an event: at most `maxLines` lines across hunks. */
export function compactDiff(diff: Diff, maxLines = 60): { hunks: DiffLine[][]; added: number; removed: number; truncated: boolean } {
  const hunks: DiffLine[][] = [];
  let used = 0;
  let truncated = false;
  for (const hunk of diff.hunks) {
    if (used >= maxLines) {
      truncated = true;
      break;
    }
    const room = maxLines - used;
    hunks.push(hunk.slice(0, room));
    if (hunk.length > room) truncated = true;
    used += Math.min(hunk.length, room);
  }
  return { hunks, added: diff.added, removed: diff.removed, truncated };
}
