import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { linksIn, parse, plain } from "./markdown.js";
import { counter, slugify } from "./slugify.js";

/** Where a page is. */
export const addressOf = (page) => `/handbook/${slugify(page.title)}`;

/** The pages in a folder. The title of a page is its first heading. */
export async function loadPages(dir) {
  const pages = [];
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".md")).sort()) {
    const markdown = await readFile(join(dir, file), "utf8");
    const heading = parse(markdown).find((b) => b.type === "heading");
    if (!heading) throw new Error(`${file} has no heading`);
    pages.push({ file, title: plain(heading.text), markdown });
  }
  return checkAddresses(pages);
}

/** Two pages cannot be at one address. */
export function checkAddresses(pages) {
  const taken = new Map();
  for (const page of pages) {
    const address = addressOf(page);
    if (taken.has(address)) throw new Error(`${page.file} and ${taken.get(address).file} are both at ${address}`);
    taken.set(address, page);
  }
  return pages;
}

/** Links to our own pages that lead nowhere, as "file: link". */
export function checkLinks(pages) {
  const ids = new Map(pages.map((p) => [addressOf(p), new Set(parse(p.markdown).filter((b) => b.type === "heading").map((h) => plain(h.text)).map(counter()))]));
  const broken = [];
  for (const page of pages) {
    for (const link of parse(page.markdown).flatMap(linksIn)) {
      if (!link.startsWith("#") && !link.startsWith("/handbook/")) continue;
      const [address, id] = link.split("#");
      const there = ids.get(address || addressOf(page));
      if (!there || (id && !there.has(id))) broken.push(`${page.file}: ${link}`);
    }
  }
  return broken;
}
