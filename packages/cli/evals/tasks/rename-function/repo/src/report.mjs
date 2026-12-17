import { getUsr } from "./users.mjs";

/** Names for a list of ids; unknown ids are skipped. getUsr returns undefined for those. */
export function names(ids) {
  return ids.map((id) => getUsr(id)).filter(Boolean).map((u) => u.name);
}
