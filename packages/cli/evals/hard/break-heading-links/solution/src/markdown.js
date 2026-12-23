import { slugify } from "./slugify.js";

/**
 * The blocks of a page, in order: { type: "heading", level, text, id }, { type: "code", text },
 * { type: "list", items } and { type: "paragraph", text }. The texts still hold inline Markdown.
 */
export function parse(markdown) {
  const blocks = [];
  let paragraph = [];
  const end = () => {
    if (paragraph.length > 0) blocks.push({ type: "paragraph", text: paragraph.join(" ") });
    paragraph = [];
  };
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (line.startsWith("```")) {
      end();
      const code = [];
      while (++i < lines.length && !lines[i].startsWith("```")) code.push(lines[i]);
      blocks.push({ type: "code", text: code.join("\n") });
    } else if (heading) {
      end();
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2] });
    } else if (/^[-*]\s+/.test(line)) {
      end();
      const items = [line.replace(/^[-*]\s+/, "")];
      while (/^[-*]\s+/.test(lines[i + 1] ?? "")) items.push(lines[++i].replace(/^[-*]\s+/, ""));
      blocks.push({ type: "list", items });
    } else if (line.trim() === "") end();
    else paragraph.push(line.trim());
  }
  end();
  giveIds(blocks);
  return blocks;
}

/**
 * Give each heading the id it has on the page. The first with a text has the id of that text, so that
 * links to it keep working. The others get the first number that no heading of the page has, or will have.
 */
function giveIds(blocks) {
  const headings = blocks.filter((b) => b.type === "heading");
  const used = new Set(headings.map((h) => slugify(plain(h.text))));
  const first = new Set();
  for (const h of headings) {
    const base = slugify(plain(h.text));
    h.id = base;
    if (first.has(base)) for (let n = 2; used.has(h.id); n++) h.id = `${base}-${n}`;
    first.add(base);
    used.add(h.id);
  }
}

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/** Inline Markdown as plain text: "See [the *rules*](x)" is "See the rules". */
export function plain(text) {
  return text.replace(LINK, "$1").replace(/[*`]+/g, "");
}

/** Where the links in a block lead. */
export function linksIn(block) {
  if (block.type === "code") return [];
  return (block.items ?? [block.text]).flatMap((t) => [...t.matchAll(LINK)].map((m) => m[2]));
}

const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Inline Markdown as HTML. */
export function inline(text) {
  return escape(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(LINK, '<a href="$2">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>");
}

export { escape };
