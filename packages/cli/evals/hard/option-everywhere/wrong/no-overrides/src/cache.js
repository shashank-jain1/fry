import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A result is used again only while these are the same: every option that can change a result.
const RESULT_OPTIONS = ["maxLineLength", "tabs", "maxFileSize"];

export function openCache(cwd, limit) {
  const path = join(cwd, ".linecheck-cache.json");
  let entries = {};
  try {
    if (existsSync(path) && statSync(path).size <= limit) entries = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // An unreadable cache is an empty one.
  }
  const key = (file, bytes, options) =>
    createHash("sha256").update(JSON.stringify([file, RESULT_OPTIONS.map((o) => options[o])])).update(bytes).digest("hex");
  return {
    find: (file, bytes, options) => entries[key(file, bytes, options)],
    keep(file, bytes, options, result) {
      entries[key(file, bytes, options)] = result;
    },
    save: () => writeFileSync(path, JSON.stringify(entries)),
  };
}
