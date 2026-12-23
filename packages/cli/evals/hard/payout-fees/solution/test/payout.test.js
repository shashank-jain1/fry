import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSettlement } from "../src/parse.js";
import { summarize } from "../src/summarize.js";

const folder = new URL("../samples/", import.meta.url);

for (const name of readdirSync(folder)) {
  test(`fees and payout agree with the processor's totals: ${name}`, () => {
    const text = readFileSync(new URL(name, folder), "utf8");
    const totals = text.trim().split("\n").at(-1).split(";").map(Number);
    const merchants = summarize(parseSettlement(text).records);
    assert.equal(merchants.reduce((n, m) => n + m.feesCents, 0), totals[4]);
    assert.equal(merchants.reduce((n, m) => n + m.payoutCents, 0), totals[5]);
  });
}
