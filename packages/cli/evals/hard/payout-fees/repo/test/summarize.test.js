import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSettlement } from "../src/parse.js";
import { report } from "../src/report.js";
import { summarize } from "../src/summarize.js";

const sample = (name) => parseSettlement(readFileSync(new URL(`../samples/${name}.txt`, import.meta.url), "utf8"));

test("adds up the sales of each merchant", () => {
  const [blumen, cafe] = summarize(sample("2024-03-04").records);
  assert.equal(blumen.merchant, "Blumen Vogt");
  assert.equal(blumen.salesCents, 17400);
  assert.equal(blumen.refundsCents, 0);
  assert.equal(cafe.salesCents, 2170);
});

test("prints a line for each merchant", () => {
  const { date, records } = sample("2024-03-04");
  const lines = report(date, summarize(records)).split("\n");
  assert.equal(lines[0], "Settlement of 2024-03-04");
  assert.match(lines[3], /^Blumen Vogt +174\.00 +0\.00/);
  assert.match(lines[4], /^Cafe Lindner +21\.70 +0\.00/);
});
