import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * Time-sortable id: a millisecond timestamp in base36 followed by random characters,
 * so ids sort by creation time in listings and in SQLite.
 */
export function newId(prefix: string, now: number = Date.now()): string {
  const time = now.toString(36).padStart(9, "0");
  const bytes = randomBytes(8);
  let rand = "";
  for (const byte of bytes) rand += ALPHABET[byte % ALPHABET.length];
  return `${prefix}_${time}${rand}`;
}

/** The short form shown in the UI: the prefix and the last eight characters. */
export function shortId(id: string): string {
  const [prefix, rest = ""] = id.split("_", 2);
  return `${prefix}_${rest.slice(-8)}`;
}
