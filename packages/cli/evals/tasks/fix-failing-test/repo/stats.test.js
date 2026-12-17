import assert from "node:assert/strict";
import { test } from "node:test";
import { mean, sum } from "./stats.js";

test("sum adds every value", () => {
  assert.equal(sum([1, 2, 3, 4]), 10);
});

test("mean of an empty list is zero", () => {
  assert.equal(mean([]), 0);
});

test("mean averages every value", () => {
  assert.equal(mean([2, 4, 6]), 4);
});
