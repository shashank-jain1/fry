import assert from "node:assert/strict";
import { test } from "node:test";
import { format } from "../src/money.js";
import { print } from "../src/print.js";

test("formats cents", () => {
  assert.equal(format(5), "0.05");
  assert.equal(format(123456), "1234.56");
});

test("prints lines, sums and the amount to pay", () => {
  const text = print([{ text: "Desk lamp", quantity: 2, unitCents: 2450, vatPercent: 20 }]);
  assert.deepEqual(text.split("\n").slice(1), [
    "Desk lamp                    49.00      9.80",
    "Sum                          49.00      9.80",
    "To pay                       58.80",
  ]);
});
