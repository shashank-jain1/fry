import assert from "node:assert/strict";
import { test } from "node:test";
import { reminder } from "../src/reminder.js";
import { statement } from "../src/statement.js";

test("a statement has a line for each invoice and a total", () => {
  const text = statement("Kern GmbH", [
    { number: "2024-001", currency: "EUR", cents: 9950 },
    { number: "2024-002", currency: "EUR", cents: 70000 },
  ]);
  assert.deepEqual(text.split("\n"), ["Statement for Kern GmbH", "", "2024-001    EUR  99.50", "2024-002    EUR 700.00", "Total       EUR 799.50"]);
});

test("a reminder names the invoice and the amount", () => {
  const text = reminder("Kern GmbH", { number: "2024-002", currency: "EUR", cents: 70000 });
  assert.match(text, /invoice 2024-002/);
  assert.match(text, /EUR 700\.00 within ten days/);
});
