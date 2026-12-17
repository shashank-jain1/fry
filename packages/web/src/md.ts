/**
 * Markdown for chat output (Phase 7 §5.4), parsed into a small tree. Rendering builds DOM nodes
 * from it with textContent only, so nothing in a model's reply is ever HTML. This module has no
 * DOM dependency and is tested in Node.
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "em"; c: Inline[] }
  | { t: "strong"; c: Inline[] }
  | { t: "del"; c: Inline[] }
  | { t: "link"; href: string; c: Inline[] }
  /** An image is shown as a link to it, never loaded (loading would send data out). */
  | { t: "image"; href: string; alt: string }
  | { t: "br" };

export type Block =
  | { t: "p"; c: Inline[] }
  | { t: "h"; level: number; c: Inline[] }
  | { t: "code"; lang: string; v: string; open?: boolean }
  | { t: "quote"; c: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: { task?: boolean; done?: boolean; c: Block[] }[] }
  | { t: "table"; align: ("left" | "center" | "right" | "")[]; head: Inline[][]; rows: Inline[][][] }
  | { t: "hr" };

/** Links are made only for these schemes; anything else stays text. */
export function safeHref(href: string): string | undefined {
  const h = href.trim();
  if (/^(https?:|mailto:)/i.test(h)) return h;
  return undefined;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const HR = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const BULLET = /^( {0,3})([-*+])\s+(.*)$/;
const ORDERED = /^( {0,3})(\d{1,9})([.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

export function parseMarkdown(text: string): Block[] {
  return parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function parseBlocks(lines: string[], depth: number): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) out.push({ t: "p", c: parseInline(para.join("\n")) });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      flush();
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const mark = fence[1]!;
      const body: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        const l = lines[i]!;
        if (l.trimStart().startsWith(mark[0]!.repeat(mark.length)) && l.trim().replace(new RegExp(`^\\${mark[0]}+`), "") === "") {
          closed = true;
          i++;
          break;
        }
        body.push(l);
        i++;
      }
      out.push({ t: "code", lang: fence[2] ?? "", v: body.join("\n"), ...(closed ? {} : { open: true }) });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      out.push({ t: "h", level: heading[1]!.length, c: parseInline(heading[2] ?? "") });
      i++;
      continue;
    }
    if (HR.test(line) && para.length === 0) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line) && depth < 8) {
      flush();
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) {
        body.push(QUOTE.exec(lines[i]!)![1]!);
        i++;
      }
      out.push({ t: "quote", c: parseBlocks(body, depth + 1) });
      continue;
    }
    if ((BULLET.test(line) || ORDERED.test(line)) && depth < 8) {
      flush();
      const ordered = ORDERED.test(line);
      const start = ordered ? Number(ORDERED.exec(line)![2]) : 1;
      const items: { task?: boolean; done?: boolean; c: Block[] }[] = [];
      let current: string[] | undefined;
      let indent = 0;
      const push = () => {
        if (!current) return;
        const first = current[0] ?? "";
        const task = /^\[([ xX])\]\s+/.exec(first);
        if (task) current[0] = first.slice(task[0].length);
        items.push({ ...(task ? { task: true, done: task[1] !== " " } : {}), c: parseBlocks(current, depth + 1) });
      };
      while (i < lines.length) {
        const l = lines[i]!;
        const m = ordered ? ORDERED.exec(l) : BULLET.exec(l);
        if (m && m[1]!.length <= 3) {
          push();
          const content = ordered ? m[4]! : m[3]!;
          indent = l.length - content.length;
          current = [content];
          i++;
          continue;
        }
        if (l.trim() === "") {
          // A blank line ends the list unless the next line is indented under the item.
          const next = lines[i + 1];
          if (next !== undefined && (next.startsWith(" ".repeat(Math.min(indent, 4))) || (ordered ? ORDERED.test(next) : BULLET.test(next)))) {
            current?.push("");
            i++;
            continue;
          }
          break;
        }
        if (/^\s+/.test(l) && current) {
          current.push(l.slice(Math.min(indent, l.length - l.trimStart().length)));
          i++;
          continue;
        }
        if (current && !FENCE.test(l) && !HEADING.test(l) && !QUOTE.test(l) && !BULLET.test(l) && !ORDERED.test(l)) {
          // A lazy continuation of the item's paragraph.
          current.push(l);
          i++;
          continue;
        }
        break;
      }
      push();
      out.push({ t: "list", ordered, start, items });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && para.length === 0) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]!).map((c) => {
        const s = c.trim();
        return s.startsWith(":") && s.endsWith(":") ? "center" : s.endsWith(":") ? "right" : s.startsWith(":") ? "left" : "";
      });
      if (head.length === align.length) {
        i += 2;
        const rows: Inline[][][] = [];
        while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim() !== "") {
          const cells = splitRow(lines[i]!);
          rows.push(head.map((_, k) => parseInline(cells[k] ?? "")));
          i++;
        }
        out.push({ t: "table", align, head: head.map((c) => parseInline(c)), rows });
        continue;
      }
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") code = !code;
    if (ch === "|" && !code) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

const ESCAPABLE = "\\`*_{}[]()#+-.!|~<>\"'";
const AUTOLINK = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i;
const BARE_URL = /^https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_~\]]/i;

/** Inline Markdown: code spans, emphasis, links, autolinks and hard breaks. */
export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const pushText = () => {
    if (text) out.push({ t: "text", v: text });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1]!;
      if (next === "\n") {
        pushText();
        out.push({ t: "br" });
        i += 2;
        continue;
      }
      if (ESCAPABLE.includes(next)) {
        text += next;
        i += 2;
        continue;
      }
    }
    if (ch === "\n") {
      if (text.endsWith("  ")) {
        text = text.replace(/ +$/, "");
        pushText();
        out.push({ t: "br" });
      } else text += "\n";
      i++;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(src.slice(i))![0];
      const close = src.indexOf(run, i + run.length);
      if (close > 0) {
        pushText();
        let v = src.slice(i + run.length, close).replace(/\n/g, " ");
        if (v.length > 2 && v.startsWith(" ") && v.endsWith(" ")) v = v.slice(1, -1);
        out.push({ t: "code", v });
        i = close + run.length;
        continue;
      }
      text += run;
      i += run.length;
      continue;
    }
    if (depth < 6 && (ch === "!" || ch === "[")) {
      const image = ch === "!";
      const open = image ? i + 1 : i;
      if (src[open] === "[") {
        const closeBracket = matching(src, open, "[", "]");
        if (closeBracket > 0 && src[closeBracket + 1] === "(") {
          const closeParen = matching(src, closeBracket + 1, "(", ")");
          if (closeParen > 0) {
            const label = src.slice(open + 1, closeBracket);
            const target = src.slice(closeBracket + 2, closeParen).trim().replace(/\s+"[^"]*"$/, "").replace(/^<(.*)>$/, "$1");
            const href = safeHref(target);
            pushText();
            if (image) out.push({ t: "image", href: href ?? "", alt: label });
            else if (href) out.push({ t: "link", href, c: parseInline(label, depth + 1) });
            else out.push(...parseInline(label, depth + 1));
            i = closeParen + 1;
            continue;
          }
        }
      }
    }
    if (ch === "<") {
      const m = AUTOLINK.exec(src.slice(i));
      if (m) {
        pushText();
        out.push({ t: "link", href: m[1]!, c: [{ t: "text", v: m[1]! }] });
        i += m[0].length;
        continue;
      }
    }
    if ((ch === "h" || ch === "H") && (i === 0 || /[\s(]/.test(src[i - 1]!))) {
      const m = BARE_URL.exec(src.slice(i));
      if (m) {
        pushText();
        out.push({ t: "link", href: m[0], c: [{ t: "text", v: m[0] }] });
        i += m[0].length;
        continue;
      }
    }
    if (depth < 6 && (ch === "*" || ch === "_" || ch === "~")) {
      const run = new RegExp(`^\\${ch}+`).exec(src.slice(i))![0];
      const n = Math.min(run.length, ch === "~" ? 2 : 3);
      const before = i > 0 ? src[i - 1]! : " ";
      const after = src[i + run.length] ?? " ";
      // Underscores inside words are not emphasis (snake_case); a delimiter must touch text.
      const opens = !/\s/.test(after) && !(ch === "_" && /\w/.test(before));
      if (opens && (ch !== "~" || n === 2)) {
        const marker = ch.repeat(n);
        const close = findClose(src, i + n, marker, ch);
        if (close > 0) {
          pushText();
          const inner = parseInline(src.slice(i + n, close), depth + 1);
          if (ch === "~") out.push({ t: "del", c: inner });
          else if (n === 3) out.push({ t: "strong", c: [{ t: "em", c: inner }] });
          else if (n === 2) out.push({ t: "strong", c: inner });
          else out.push({ t: "em", c: inner });
          i = close + n;
          continue;
        }
      }
      text += run;
      i += run.length;
      continue;
    }
    text += ch;
    i++;
  }
  pushText();
  return out;
}

function matching(src: string, at: number, open: string, close: string): number {
  let depth = 0;
  for (let i = at; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > 0) i = end;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
    if (ch === "\n" && src[i + 1] === "\n") return -1;
  }
  return -1;
}

function findClose(src: string, from: number, marker: string, ch: string): number {
  for (let i = from; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > 0) i = end;
      continue;
    }
    if (src.startsWith(marker, i) && i > from && !/\s/.test(src[i - 1]!)) {
      const after = src[i + marker.length] ?? " ";
      if (ch === "_" && /\w/.test(after)) continue;
      // Exactly this many: "**" must not be the start of "***" that belongs elsewhere.
      if (src[i + marker.length] === ch && marker.length < 3) {
        i += src.slice(i).match(new RegExp(`^\\${ch}+`))![0].length - 1;
        continue;
      }
      return i;
    }
  }
  return -1;
}

/** Plain text of inline nodes, for titles and copying. */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes.map((n) => (n.t === "text" || n.t === "code" ? n.v : n.t === "br" ? "\n" : n.t === "image" ? n.alt : inlineText(n.c))).join("");
}
