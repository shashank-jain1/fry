import assert from "node:assert/strict";
import { test } from "node:test";
import { displayWidth } from "../../src/width.js";

test("columns that a text takes", () => {
  assert.equal(displayWidth("abc…"), 4);
  assert.equal(displayWidth("東京"), 4);
  assert.equal(displayWidth("🚀!"), 3);
  assert.equal(displayWidth("e\u0301"), 1);
  assert.equal(displayWidth("\x1b[31mred\x1b[0m"), 3);
});
