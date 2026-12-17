import { parseAnsi } from "./ansi.js";
import { type Block, type Inline, parseMarkdown } from "./md.js";

/**
 * DOM helpers. Every piece of text goes in with textContent or a Text node: nothing from a
 * session is ever parsed as HTML (Phase 7 §3).
 */

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | undefined | ((e: Event) => void)>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs | null = null, ...children: (Child | Child[])[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v as EventListener);
      else if (k === "class") el.className = String(v);
      else if (k === "text") el.textContent = String(v);
      else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: (Child | Child[])[]): void {
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** An inline SVG icon from a small fixed set (no external files, no innerHTML). */
const ICONS: Record<string, string> = {
  plus: "M12 5v14M5 12h14",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5",
  menu: "M4 6h16M4 12h16M4 18h16",
  panel: "M4 4h16v16H4zM15 4v16",
  stop: "M7 7h10v10H7z",
  send: "M5 12h14M13 6l6 6-6 6",
  copy: "M8 8h11v11H8zM5 16V5h11",
  close: "M6 6l12 12M18 6L6 18",
  board: "M4 5h4v14H4zM10 5h4v9h-4zM16 5h4v6h-4z",
  flow: "M6 4v5M6 15v5M18 9v6M6 9a3 3 0 1 0 0 6M18 9a3 3 0 1 0 0-6M18 15a3 3 0 1 0 0 6M9 12h6",
  gear: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1",
  chevron: "M9 6l6 6-6 6",
  lock: "M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3",
  memory: "M5 4h14v16H5zM9 8h6M9 12h6M9 16h3",
};

export function icon(name: string, label?: string): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", label ? "false" : "true");
  if (label) svg.setAttribute("aria-label", label);
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name] ?? "");
  svg.appendChild(path);
  return svg;
}

// ── Markdown ───────────────────────────────────────────────────

function inlineNodes(nodes: readonly Inline[]): Node[] {
  return nodes.map((n): Node => {
    switch (n.t) {
      case "text":
        return document.createTextNode(n.v);
      case "code":
        return h("code", { text: n.v });
      case "em":
        return h("em", null, inlineNodes(n.c));
      case "strong":
        return h("strong", null, inlineNodes(n.c));
      case "del":
        return h("del", null, inlineNodes(n.c));
      case "br":
        return h("br");
      case "link":
        return h("a", { href: n.href, target: "_blank", rel: "noopener noreferrer", title: n.href }, inlineNodes(n.c));
      case "image":
        // Shown as a link, never loaded.
        return n.href ? h("a", { href: n.href, target: "_blank", rel: "noopener noreferrer", title: n.href, class: "md-image" }, `🖼 ${n.alt || "image"}`) : document.createTextNode(`🖼 ${n.alt}`);
    }
  });
}

function blockNode(b: Block): Node {
  switch (b.t) {
    case "p":
      return h("p", null, inlineNodes(b.c));
    case "h":
      return h(`h${Math.min(6, Math.max(1, b.level))}` as "h1", null, inlineNodes(b.c));
    case "hr":
      return h("hr");
    case "quote":
      return h("blockquote", null, b.c.map(blockNode));
    case "code":
      return codeBlock(b.v, b.lang);
    case "list": {
      const list = b.ordered ? h("ol", b.start !== 1 ? { start: b.start } : null) : h("ul");
      for (const item of b.items) {
        const li = h("li", item.task ? { class: "task" } : null);
        if (item.task) li.appendChild(h("input", { type: "checkbox", disabled: true, ...(item.done ? { checked: true } : {}) }));
        // A single paragraph renders inline, without the paragraph's margin.
        if (item.c.length === 1 && item.c[0]!.t === "p") append(li, inlineNodes(item.c[0]!.c));
        else append(li, item.c.map(blockNode));
        list.appendChild(li);
      }
      return list;
    }
    case "table": {
      const align = (i: number) => (b.align[i] ? { class: `align-${b.align[i]}` } : null);
      return h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          null,
          h("thead", null, h("tr", null, b.head.map((c, i) => h("th", align(i), inlineNodes(c))))),
          h("tbody", null, b.rows.map((r) => h("tr", null, r.map((c, i) => h("td", align(i), inlineNodes(c)))))),
        ),
      );
    }
  }
}

export function codeBlock(text: string, lang = ""): HTMLElement {
  const copy = h("button", { class: "copy", title: "Copy", type: "button" }, icon("copy"), "Copy");
  copy.addEventListener("click", () => {
    void navigator.clipboard?.writeText(text).then(() => {
      copy.lastChild!.textContent = "Copied";
      setTimeout(() => (copy.lastChild!.textContent = "Copy"), 1200);
    });
  });
  return h("div", { class: "code" }, h("div", { class: "code-head" }, h("span", { class: "lang", text: lang }), copy), h("pre", null, h("code", { text })));
}

/** Markdown into a fresh element. */
export function markdown(text: string): HTMLElement {
  const root = h("div", { class: "md" });
  for (const b of parseMarkdown(text)) root.appendChild(blockNode(b));
  return root;
}

/**
 * Markdown for text still streaming: blocks before the last are kept from the previous render
 * when their source is unchanged, so long replies do not re-render on every delta.
 */
export class StreamingMarkdown {
  readonly el = h("div", { class: "md" });
  private blocks: { key: string; node: Node }[] = [];

  update(text: string): void {
    const parsed = parseMarkdown(text);
    const keys = parsed.map((b) => JSON.stringify(b));
    let same = 0;
    // The last rendered block may have grown, so it is redone unless it is identical.
    while (same < keys.length && same < this.blocks.length && this.blocks[same]!.key === keys[same]) same++;
    for (const old of this.blocks.splice(same)) this.el.removeChild(old.node);
    for (let i = same; i < parsed.length; i++) {
      const node = blockNode(parsed[i]!);
      this.el.appendChild(node);
      this.blocks.push({ key: keys[i]!, node });
    }
  }
}

// ── terminal output and diffs ─────────────────────────────────

const ANSI_CLASSES = ["k", "r", "g", "y", "b", "m", "c", "w"];

export function terminal(text: string): HTMLElement {
  const pre = h("pre", { class: "term" });
  for (const run of parseAnsi(text)) {
    const classes: string[] = [];
    const span = document.createElement("span");
    if (typeof run.fg === "number") classes.push(`fg-${run.fg >= 8 ? "b" : ""}${ANSI_CLASSES[run.fg % 8]}`);
    else if (run.fg) span.style.color = run.fg;
    if (typeof run.bg === "number") classes.push(`bg-${ANSI_CLASSES[run.bg % 8]}`);
    else if (run.bg) span.style.backgroundColor = run.bg;
    if (run.bold) classes.push("b");
    if (run.dim) classes.push("dim");
    if (run.italic) classes.push("i");
    if (run.underline) classes.push("u");
    if (classes.length === 0 && !span.style.color && !span.style.backgroundColor) {
      pre.appendChild(document.createTextNode(run.text));
      continue;
    }
    span.className = classes.join(" ");
    span.textContent = run.text;
    pre.appendChild(span);
  }
  return pre;
}

interface DiffLine {
  kind: "context" | "add" | "del";
  oldNo?: number;
  newNo?: number;
  text: string;
}

/** A tool's compact diff ({ hunks, added, removed, truncated }) as a table of lines. */
export function diffView(diff: { hunks?: DiffLine[][]; truncated?: boolean }, maxLines = 40): HTMLElement {
  const wrap = h("div", { class: "diff" });
  let shown = 0;
  let hidden = 0;
  const table = h("table");
  for (const [hi, hunk] of (diff.hunks ?? []).entries()) {
    if (hi > 0) table.appendChild(h("tr", { class: "gap" }, h("td", { colspan: 3, text: "⋯" })));
    for (const line of hunk) {
      if (shown >= maxLines) {
        hidden++;
        continue;
      }
      shown++;
      const mark = line.kind === "add" ? "+" : line.kind === "del" ? "−" : " ";
      table.appendChild(
        h("tr", { class: line.kind }, h("td", { class: "no", text: String(line.kind === "add" ? (line.newNo ?? "") : (line.oldNo ?? line.newNo ?? "")) }), h("td", { class: "mark", text: mark }), h("td", { class: "text", text: line.text })),
      );
    }
  }
  wrap.appendChild(table);
  if (hidden > 0 || diff.truncated) {
    const more = h("button", { class: "more", type: "button", text: hidden > 0 ? `Show ${hidden} more lines` : "The diff was cut short" });
    if (hidden > 0) more.addEventListener("click", () => wrap.replaceWith(diffView(diff, Number.MAX_SAFE_INTEGER)));
    wrap.appendChild(more);
  }
  return wrap;
}

/** Relative time for the sidebar. */
export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export function shortPath(path: string, home: string): string {
  return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}
