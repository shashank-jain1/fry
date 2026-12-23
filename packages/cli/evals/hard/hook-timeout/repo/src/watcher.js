import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const look = (folder) => new Map(readdirSync(folder, { recursive: true }).map((f) => [f, statSync(join(folder, f), { throwIfNoEntry: false })?.mtimeMs]));

/** Calls `on("change")` and `on("remove")`, once things have been quiet for `debounceMs`. */
export function watchFolder({ folder, pollMs, debounceMs }, on) {
  let before = look(folder);
  const pending = new Set();
  let quietSince = Date.now();
  return setInterval(() => {
    const now = look(folder);
    if ([...now].some(([f, time]) => before.get(f) !== time)) pending.add("change");
    if ([...before.keys()].some((f) => !now.has(f))) pending.add("remove");
    if (now.size !== before.size || [...now].some(([f, time]) => before.get(f) !== time)) quietSince = Date.now();
    before = now;
    if (!pending.size || Date.now() - quietSince < debounceMs) return;
    for (const event of pending) on(event);
    pending.clear();
  }, pollMs);
}
