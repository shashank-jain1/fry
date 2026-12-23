import { contents } from "./contents.js";
import { escape, inline, parse, plain } from "./markdown.js";
import { counter } from "./slugify.js";

/** The HTML of a page, with its contents after the first heading. */
export function renderPage(page) {
  const idOf = counter();
  let first = true;
  const out = [];
  for (const block of parse(page.markdown)) {
    if (block.type === "heading") {
      out.push(`<h${block.level} id="${idOf(plain(block.text))}">${inline(block.text)}</h${block.level}>`);
      if (first) out.push(contents(page));
      first = false;
    } else if (block.type === "code") out.push(`<pre><code>${escape(block.text)}</code></pre>`);
    else if (block.type === "list") out.push(`<ul>${block.items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    else out.push(`<p>${inline(block.text)}</p>`);
  }
  return out.filter(Boolean).join("\n");
}
