import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { monthlyExport } from "../src/export.js";
import { statement } from "../src/statement.js";

const docs = JSON.parse(readFileSync(new URL("../data/invoices.json", import.meta.url), "utf8"));
/** The export as objects, by column name. */
const rows = (csv) => {
  const [head, ...lines] = csv.trimEnd().split("\n").map((l) => l.replace(/"([^"]*)"/g, (_, s) => s.replaceAll(",", ";")).split(","));
  return lines.map((l) => Object.fromEntries(head.map((h, i) => [h, l[i]])));
};

test("one line for each billed customer", () => {
  const [bakery, lamps, ...rest] = rows(monthlyExport(docs, "2026-03"));
  assert.equal(rest.length, 0);
  assert.equal(bakery.customer, "Bakery Roth");
  assert.equal(bakery.invoices, "1");
  assert.equal(bakery.net, "99.90");
  assert.equal(lamps.net, "32.35");
  assert.equal(lamps.credits, "3.35");
});

test("the statement", () => {
  assert.match(statement(docs, "Bakery Roth", "2026-03"), /before tax: 99\.90$/);
});

test("the total is what the customer has to pay, in cents", () => {
  const [bakery, lamps] = rows(monthlyExport(docs, "2026-03"));
  assert.equal(bakery.total_cents, "10689"); // 9990 + 699
  assert.equal(lamps.total_cents, "3451"); // 3235 + 615, less 335 + 64
});
