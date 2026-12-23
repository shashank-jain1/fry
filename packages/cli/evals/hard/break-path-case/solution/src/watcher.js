import { pathKey } from "./paths.js";

/**
 * Carry what the file watcher saw into the index. `events` are { type, path, to, changed } in the order
 * they came, with type "change", "delete" or "rename"; `read` gives the text of a file, or undefined
 * when it is gone by now. Of several changes to a file in one batch only the last is read.
 */
export function applyEvents(index, events, read) {
  const last = new Map();
  const key = (path) => pathKey(path, index.platform);
  events.forEach((e, i) => {
    if (e.type === "change") last.set(key(e.path), i);
  });
  events.forEach((e, i) => {
    if (e.type === "delete") index.remove(e.path);
    else if (e.type === "rename") index.rename(e.path, e.to);
    else if (last.get(key(e.path)) === i) {
      const text = read(e.path);
      if (text === undefined) index.remove(e.path);
      else index.update(e.path, text, e.changed);
    }
  });
}
