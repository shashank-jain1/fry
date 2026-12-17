/**
 * Fry's GitHub-flavoured Markdown → Telegram's HTML subset (Phase 5 §5.3), and splitting long
 * Markdown into message-sized chunks. Splitting happens on the Markdown, before conversion, so a
 * cut never lands inside a tag; a chunk whose HTML grows past the limit is split again, smaller.
 */

// ── fences ──────────────────────────────────────────────────────

interface Fence {
  /** The fence characters that opened the block (``` or ~~~, possibly longer). */
  marker: string;
  lang: string;
}

function parseFence(line: string): Fence | undefined {
  const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return undefined;
  const marker = m[1]!;
  const info = m[2]!.trim();
  if (marker[0] === "`" && info.includes("`")) return undefined;
  const lang = (info.split(/\s+/)[0] ?? "").replace(/[^\w+#.-]/g, "");
  return { marker, lang };
}

function closesFence(line: string, marker: string): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1]![0] === marker[0] && m[1]!.length >= marker.length;
}

interface FenceRange {
  /** Index of the opening fence line's first character. */
  start: number;
  /** Index just past the opening fence line (its newline, if any). */
  openEnd: number;
  /** Index just past the closing fence line (text length when unclosed). */
  end: number;
  openLine: string;
  marker: string;
}

function fenceRanges(text: string): FenceRange[] {
  const ranges: FenceRange[] = [];
  let open: Omit<FenceRange, "end"> | undefined;
  let pos = 0;
  for (const line of text.split("\n")) {
    if (!open) {
      const f = parseFence(line);
      if (f) open = { start: pos, openEnd: pos + line.length, openLine: line, marker: f.marker };
    } else if (closesFence(line, open.marker)) {
      ranges.push({ ...open, end: pos + line.length });
      open = undefined;
    }
    pos += line.length + 1;
  }
  if (open) ranges.push({ ...open, end: text.length });
  return ranges;
}

// ── escaping ────────────────────────────────────────────────────

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

const SAFE_URL = /^(?:https?:|tg:|mailto:)/i;

// ── inline formatting ───────────────────────────────────────────

const HOLD_OPEN = "";
const HOLD_CLOSE = "";
const HOLD_RE = /(\d+)/g;

/** True when every tag in an HTML fragment is closed inside it, in order. */
function balanced(html: string): boolean {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
    if (!m[1]) stack.push(m[2]!);
    else if (stack.pop() !== m[2]) return false;
  }
  return stack.length === 0;
}

function wrap(tag: string) {
  return (match: string, inner: string): string => (balanced(inner) ? `<${tag}>${inner}</${tag}>` : match);
}

/** Bold, italic and strikethrough on already-escaped text. */
function emphasis(s: string): string {
  return s
    .replace(/\*\*\*(?=\S)([^*]*?\S)\*\*\*/g, (m, inner: string) => (balanced(inner) ? `<b><i>${inner}</i></b>` : m))
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, wrap("b"))
    .replace(/(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu, wrap("b"))
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, wrap("s"))
    .replace(/(?<![\p{L}\p{N}_*\\])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\p{L}\p{N}_*])/gu, wrap("i"))
    .replace(/(?<![\p{L}\p{N}_\\])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/gu, wrap("i"));
}

const CODE_SPAN = /(?<!`)(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g;
const AUTOLINK = /<((?:https?|mailto|tg):[^\s<>]+)>/gi;
const LINK = /(!?)\[([^\]\n]*)\]\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>]+/gi;
const BACKSLASH = /\\([!-/:-@[-`{-~])/g;

function inline(text: string): string {
  const slots: string[] = [];
  const hold = (html: string) => `${HOLD_OPEN}${slots.push(html) - 1}${HOLD_CLOSE}`;
  const rest = (t: string) => emphasis(escapeHtml(t.replace(BACKSLASH, (_m, c: string) => hold(escapeHtml(c)))));

  let s = text.replace(CODE_SPAN, (_m, _ticks: string, code: string) => {
    const body = /^ .*[^ ].* $/s.test(code) ? code.slice(1, -1) : code;
    return hold(`<code>${escapeHtml(body)}</code>`);
  });
  // A URL that spans a held piece (a code span) is not a link: the piece would land inside href.
  s = s.replace(AUTOLINK, (m, url: string) => (url.includes(HOLD_OPEN) ? m : hold(`<a href="${escapeAttr(url)}">${escapeHtml(url)}</a>`)));
  s = s.replace(LINK, (m, bang: string, label: string, url: string) => {
    if (!SAFE_URL.test(url) || url.includes(HOLD_OPEN)) return m;
    const shown = label.trim() || (bang ? "image" : url);
    return hold(`<a href="${escapeAttr(url)}">${rest(shown)}</a>`);
  });
  // Bare URLs are left for Telegram to link, but kept away from the emphasis rules (a_b_c).
  s = s.replace(BARE_URL, (m) => hold(escapeHtml(m)));
  s = rest(s);
  for (let depth = 0; depth < 5 && s.includes(HOLD_OPEN); depth++) s = s.replace(HOLD_RE, (_m, n: string) => slots[Number(n)] ?? "");
  return s;
}

// ── blocks ──────────────────────────────────────────────────────

const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

function isTableStart(lines: string[], i: number): boolean {
  const head = lines[i]!;
  const sep = lines[i + 1];
  return head.includes("|") && sep !== undefined && sep.includes("|") && sep.includes("-") && TABLE_SEPARATOR.test(sep);
}

function tableCells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) =>
    c
      .trim()
      .replace(/\\\|/g, "|")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1"),
  );
}

/** A table, aligned in monospace so it reads on a phone. */
function renderTable(rows: string[]): string {
  const cells = rows.map((r, i) => (i === 1 && TABLE_SEPARATOR.test(r) ? undefined : tableCells(r)));
  const widths: number[] = [];
  for (const row of cells) row?.forEach((c, j) => (widths[j] = Math.max(widths[j] ?? 0, c.length)));
  const lines = cells.map((row) =>
    row
      ? widths
          .map((w, j) => (row[j] ?? "").padEnd(w))
          .join(" | ")
          .trimEnd()
      : widths.map((w) => "-".repeat(Math.max(w, 1))).join("-+-"),
  );
  return `<pre>${escapeHtml(lines.join("\n"))}</pre>`;
}

function convertLine(line: string): string {
  const heading = /^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
  if (heading) return heading[1] ? `<b>${inline(heading[1])}</b>` : "";
  if (/^ {0,3}([-*_])(?: *\1){2,} *$/.test(line)) return "──────────";
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) {
    let item = bullet[2]!;
    let box = "";
    const task = /^\[([ xX])\]\s+(.*)$/.exec(item);
    if (task) {
      box = task[1] === " " ? "☐ " : "☑ ";
      item = task[2]!;
    }
    return `${bullet[1]}• ${box}${inline(item)}`;
  }
  return inline(line);
}

/** Converts Fry's Markdown to Telegram's HTML subset; everything else is escaped. */
export function toTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").replace(/[]/g, "").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFence(line);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !closesFence(lines[i]!, fence.marker); i++) body.push(lines[i]!);
      i++;
      const code = escapeHtml(body.join("\n"));
      out.push(fence.lang ? `<pre><code class="language-${escapeAttr(fence.lang)}">${code}</code></pre>` : `<pre>${code}</pre>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      const rows: string[] = [];
      for (; i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== ""; i++) rows.push(lines[i]!);
      out.push(renderTable(rows));
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      const quoted: string[] = [];
      for (; i < lines.length && /^ {0,3}>/.test(lines[i]!); i++) quoted.push(convertLine(lines[i]!.replace(/^ {0,3}> ?/, "")));
      out.push(`<blockquote>${quoted.join("\n")}</blockquote>`);
      continue;
    }
    out.push(convertLine(line));
    i++;
  }
  return out.join("\n");
}

// ── splitting ───────────────────────────────────────────────────

interface Cut {
  chunk: string;
  next: string;
}

/** Scans down from `from` to `to` for the first position that passes `test`. */
function scanDown(from: number, to: number, test: (p: number) => boolean): number {
  for (let p = from; p >= to; p--) if (test(p)) return p;
  return -1;
}

function avoidSurrogateSplit(text: string, at: number): number {
  const code = text.charCodeAt(at - 1);
  return at > 1 && code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

function cutOnce(rest: string, limit: number): Cut {
  const fences = fenceRanges(rest);
  const fenceAt = (p: number) => fences.find((f) => f.start < p && p < f.end);
  const outside = (p: number) => !fenceAt(p);
  const top = Math.min(limit, rest.length - 1);
  const half = Math.floor(limit / 2);
  const third = Math.floor(limit * 0.3);
  const atBreak = (p: number): Cut => ({ chunk: rest.slice(0, p).trimEnd(), next: rest.slice(p + 1).replace(/^\n+/, "") });

  // 1. A paragraph break, 2. a line break, 3. a space — not too early, and outside code.
  let p = scanDown(top, half, (q) => rest[q] === "\n" && rest[q + 1] === "\n" && outside(q));
  if (p < 0) p = scanDown(top, third, (q) => rest[q] === "\n" && outside(q));
  if (p > 0) return atBreak(p);
  p = scanDown(top, third, (q) => rest[q] === " " && outside(q));
  if (p > 0) return { chunk: rest.slice(0, p), next: rest.slice(p + 1) };
  // 4. Any line break outside code, even an early one (say, just before a long code block).
  p = scanDown(top, 1, (q) => rest[q] === "\n" && outside(q));
  if (p > 0) return atBreak(p);

  // 5. Inside a code block too long to keep whole: close the fence at a line break and reopen it.
  p = scanDown(top, 1, (q) => {
    const f = rest[q] === "\n" ? fenceAt(q) : undefined;
    return !!f && q > f.openEnd && q + 1 + f.marker.length <= limit;
  });
  if (p > 0) {
    const f = fenceAt(p)!;
    return { chunk: `${rest.slice(0, p)}\n${f.marker}`, next: `${f.openLine}\n${rest.slice(p + 1)}` };
  }

  // 6. A hard cut, closing and reopening the fence if it lands in code.
  const f = fenceAt(limit);
  if (f) {
    const at = avoidSurrogateSplit(rest, limit - 1 - f.marker.length);
    if (at > f.openEnd + 1 && at > f.openLine.length + 1) {
      return { chunk: `${rest.slice(0, at)}\n${f.marker}`, next: `${f.openLine}\n${rest.slice(at)}` };
    }
  }
  const at = avoidSurrogateSplit(rest, limit);
  return { chunk: rest.slice(0, at), next: rest.slice(at) };
}

/**
 * Splits Markdown into chunks of at most `limit` characters, preferring paragraph breaks, then
 * line breaks, then spaces, and keeping fenced code blocks whole when it can. A code block longer
 * than the limit is closed at the cut and reopened in the next chunk. Blank text gives no chunks.
 */
export function splitMessage(text: string, limit: number): string[] {
  if (!(limit >= 1)) throw new RangeError(`splitMessage: limit must be at least 1 (got ${limit})`);
  const chunks: string[] = [];
  let rest = text.replace(/\r\n?/g, "\n");
  while (rest.length > limit) {
    const { chunk, next } = cutOnce(rest, Math.floor(limit));
    if (chunk.trim()) chunks.push(chunk);
    rest = next;
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

export interface TelegramChunk {
  /** Telegram HTML, at most the limit long. */
  html: string;
  /** The Markdown it came from, sent as plain text if Telegram rejects the HTML. */
  plain: string;
}

/** Splits Markdown and converts each chunk, splitting again any chunk whose HTML outgrew the limit. */
export function toTelegramChunks(markdown: string, limit = 4096): TelegramChunk[] {
  const out: TelegramChunk[] = [];
  const add = (md: string) => {
    const html = toTelegramHtml(md);
    if (html.length <= limit || md.length <= 1) {
      out.push({ html, plain: md });
      return;
    }
    const smaller = Math.max(1, Math.min(md.length - 1, Math.floor(((md.length * limit) / html.length) * 0.95)));
    for (const part of splitMessage(md, smaller)) add(part);
  };
  for (const md of splitMessage(markdown, limit)) add(md);
  return out;
}
