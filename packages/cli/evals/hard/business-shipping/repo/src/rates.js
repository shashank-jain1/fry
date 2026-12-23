import { readFileSync } from "node:fs";
import { memo } from "./memo.js";

const file = new URL("../data/zones.json", import.meta.url);

/** The shipping prices for a country. */
export const ratesFor = memo((country) => {
  const zones = JSON.parse(readFileSync(file, "utf8"));
  const zone = zones.find((z) => z.countries.includes(country));
  if (!zone) throw new Error(`We do not ship to ${country}`);
  return zone;
});
