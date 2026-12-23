import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetAll, memo } from "../src/memo.js";

test("does the work once, until it is told to forget", () => {
  let calls = 0;
  const double = memo((n) => {
    calls++;
    return n * 2;
  });
  assert.equal(double(4), 8);
  assert.equal(double(4), 8);
  assert.equal(calls, 1);
  assert.equal(double(5), 10);
  assert.equal(calls, 2);
  forgetAll();
  assert.equal(double(4), 8);
  assert.equal(calls, 3);
});
