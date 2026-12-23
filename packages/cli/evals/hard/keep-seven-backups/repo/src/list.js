import { readCatalog } from "./catalog.js";

export function list(folder) {
  return readCatalog(folder)
    .toSorted((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
    .map((e) => `${e.startedAt}  ${e.database}  ${e.id}  ${e.state}${e.base ? ` (on ${e.base})` : ""}${e.hold ? " HOLD" : ""}`);
}
