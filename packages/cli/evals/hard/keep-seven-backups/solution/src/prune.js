import { rmSync } from "node:fs";
import { dumpPath, readCatalog, writeCatalog } from "./catalog.js";

export const KEEP = 7;

/** Which entries stay: what docs/restoring.md promises, and everything that is needed to restore that. */
export function toKeep(entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const keep = new Set();
  const add = (entry) => {
    for (let e = entry; e && !keep.has(e); e = byId.get(e.base)) keep.add(e);
  };
  const seen = {};
  for (const e of entries.toSorted((a, b) => (a.startedAt < b.startedAt ? 1 : -1))) {
    if (e.hold || e.state === "running") add(e);
    else if (e.state === "complete") {
      seen[e.database] = (seen[e.database] ?? 0) + 1;
      if (seen[e.database] <= KEEP) add(e);
    }
  }
  return keep;
}

/** Deletes the rest. Gives the ids that are gone. */
export function prune(folder) {
  const entries = readCatalog(folder);
  const keep = toKeep(entries);
  const gone = entries.filter((e) => !keep.has(e));
  // The catalog first: a file without an entry only takes up room, an entry without its file is a broken promise.
  if (gone.length) writeCatalog(folder, entries.filter((e) => keep.has(e)));
  for (const { id } of gone) rmSync(dumpPath(folder, id), { force: true });
  return gone.map((e) => e.id);
}
