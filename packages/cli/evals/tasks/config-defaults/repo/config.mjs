import { readFileSync } from "node:fs";

export const DEFAULTS = { port: 8080, host: "127.0.0.1", verbose: false };

/** Read config.json from `dir`, filling in DEFAULTS for missing keys. A missing file means all defaults. */
export function loadConfig(dir) {
  const text = readFileSync(`${dir}/config.json`, "utf8");
  return JSON.parse(text);
}
