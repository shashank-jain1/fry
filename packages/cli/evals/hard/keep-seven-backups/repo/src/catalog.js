import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const dumpPath = (folder, id) => join(folder, `${id}.dump`);

export const readCatalog = (folder) => JSON.parse(readFileSync(join(folder, "catalog.json"), "utf8"));

/** In one step, so that nobody ever reads half a catalog. */
export function writeCatalog(folder, entries) {
  const path = join(folder, "catalog.json");
  writeFileSync(`${path}.new`, JSON.stringify(entries, null, 2));
  renameSync(`${path}.new`, path);
}
