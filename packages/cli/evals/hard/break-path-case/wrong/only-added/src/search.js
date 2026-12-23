import { below } from "./paths.js";

/** The files that hold all words of the query, as { path, name }, those with one of them in the name first. */
export function search(index, query) {
  const words = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (words.length === 0) return [];
  const hits = [];
  for (const path of index.paths) {
    const file = index.get(path);
    if (words.every((w) => file.words.some((x) => x.startsWith(w)))) hits.push({ path, name: path.slice(path.lastIndexOf("/") + 1) });
  }
  const named = (hit) => words.some((w) => hit.name.toLowerCase().includes(w));
  return [...hits.filter(named), ...hits.filter((h) => !named(h))];
}

/** The files as the file list shows them: by folder, below the root of the workspace. */
export function fileList(index) {
  const folders = new Map();
  for (const path of index.paths) {
    const rest = below(path, index.root, index.platform);
    const cut = rest.lastIndexOf("/");
    const folder = cut < 0 ? "" : rest.slice(0, cut);
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push(rest.slice(cut + 1));
  }
  return [...folders].map(([folder, files]) => ({ folder, files }));
}
