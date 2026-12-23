import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettlement } from "../src/parse.js";

test("reads the date, the sales and the refunds", () => {
  const { date, records } = parseSettlement("H;2024-01-02;X\nS;Shop;A-1;1000;59\nR;Shop;A-1;400;4\nT;2;1000;400;0;0\n");
  assert.equal(date, "2024-01-02");
  assert.equal(records.length, 2);
  assert.deepEqual(records[0], { type: "sale", merchant: "Shop", reference: "A-1", amountCents: 1000, feeCents: 59 });
  assert.equal(records[1].type, "refund");
});

test("refuses a record it does not know", () => {
  assert.throws(() => parseSettlement("X;1;2"), /Unknown record type "X"/);
});
