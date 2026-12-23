import { readFileSync } from "node:fs";

/** An amount in a foreign currency, in euro cents. */
export function toEuro(cents, currency) {
  if (currency === "EUR") return cents;
  const rates = JSON.parse(readFileSync(new URL("../data/rates.json", import.meta.url), "utf8"));
  if (!rates[currency]) throw new Error(`No rate for ${currency}`);
  return Math.round(cents * rates[currency]);
}
