import { readFileSync } from "node:fs";
import { dumpPath, readCatalog } from "./catalog.js";

/** The text of the full backup and of every incremental one after it, up to `id`. */
export function restore(folder, id) {
  const entry = readCatalog(folder).find((e) => e.id === id);
  if (!entry) throw new Error(`there is no backup ${id}`);
  if (entry.state !== "complete") throw new Error(`${id} is ${entry.state}`);
  return (entry.base ? restore(folder, entry.base) : "") + readFileSync(dumpPath(folder, id), "utf8");
}
