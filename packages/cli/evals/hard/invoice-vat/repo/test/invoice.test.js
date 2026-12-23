import assert from "node:assert/strict";
import { test } from "node:test";
import { invoice } from "../src/invoice.js";

test("a single line", () => {
  const result = invoice([{ text: "Desk lamp", quantity: 2, unitCents: 2450, vatPercent: 20 }]);
  assert.equal(result.netCents, 4900);
  assert.equal(result.vatCents, 980);
  assert.equal(result.totalCents, 5880);
});

test("different rates on one invoice", () => {
  const result = invoice([
    { text: "Handbook", quantity: 1, unitCents: 3000, vatPercent: 10 },
    { text: "Stapler", quantity: 1, unitCents: 1500, vatPercent: 20 },
  ]);
  assert.equal(result.vatCents, 600);
  assert.equal(result.totalCents, 5100);
});

test("a line with a discount", () => {
  const result = invoice([{ text: "Office chair", quantity: 4, unitCents: 12000, discountPercent: 25, vatPercent: 20 }]);
  assert.equal(result.netCents, 36000);
  assert.equal(result.vatCents, 7200);
  assert.equal(result.totalCents, 43200);
});

test("an invoice with several lines", () => {
  const result = invoice([
    { text: "Paper, A4", quantity: 3, unitCents: 449, vatPercent: 20 },
    { text: "Folder", quantity: 12, unitCents: 131, discountPercent: 10, vatPercent: 20 },
    { text: "Marker", quantity: 6, unitCents: 137, vatPercent: 20 },
  ]);
  assert.equal(result.netCents, 3584);
  assert.equal(result.vatCents, 717);
  assert.equal(result.totalCents, 4301);
});
