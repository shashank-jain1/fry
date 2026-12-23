import assert from "node:assert/strict";
import { test } from "node:test";
import { ledger } from "../src/ledger.js";
import { toEuro } from "../src/rates.js";

const read = (csv) => csv.split("\n").map((line) => line.split(","));

test("dollars are listed with their value in euro", () => {
  const [, row] = read(ledger([{ number: "2024-011", currency: "USD", cents: 5000 }]));
  assert.equal(Number(row[3]) * 100, toEuro(5000, "USD"));
});

test("every invoice is a row with four fields", () => {
  const rows = read(
    ledger([
      { number: "2024-001", currency: "EUR", cents: 9950 },
      { number: "2024-007", currency: "EUR", cents: 1840000 },
    ]),
  );
  assert.deepEqual(rows[1], ["2024-001", "EUR", "99.50", "99.50"]);
  assert.deepEqual(rows[2], ["2024-007", "EUR", "18400.00", "18400.00"]);
});

test("pounds are listed with their value in euro", () => {
  const [, row] = read(ledger([{ number: "2024-012", currency: "GBP", cents: 5000 }]));
  assert.equal(Number(row[3]) * 100, toEuro(5000, "GBP"));
});
