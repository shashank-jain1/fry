import { readFile, writeFile } from "node:fs/promises";
import { FileIndex } from "./file-index.js";

const VERSION = 1;

/** The index as text, to be read by `fromJson` of this and other versions. */
export function toJson(index) {
  const files = Object.fromEntries(
    index.paths.map((path) => {
      const { changed, words } = index.get(path);
      return [path, { changed, words }];
    }),
  );
  return `${JSON.stringify({ version: VERSION, files }, null, 1)}\n`;
}

/** An index with what was saved. Files that are ignored by now, or not in this workspace, are left out. */
export function fromJson(text, options) {
  const index = new FileIndex(options);
  const saved = JSON.parse(text);
  if (saved.version !== VERSION) return index;
  for (const [path, file] of Object.entries(saved.files)) if (index.wants(path)) index.files.set(path, { path, ...file });
  return index;
}

export async function save(index, file) {
  await writeFile(file, toJson(index));
}

/** The saved index, or an empty one when there is none that can be read. */
export async function load(file, options) {
  try {
    return fromJson(await readFile(file, "utf8"), options);
  } catch {
    return new FileIndex(options);
  }
}
