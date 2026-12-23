import assert from "node:assert/strict";
import { test } from "node:test";
import { sortRows } from "../src/sort.js";

test("numbers are sorted as numbers", () => {
  assert.deepEqual(sortRows(["n"], [["10"], ["9"], ["-1"]], "n"), [["-1"], ["9"], ["10"]]);
});

test("everything else is sorted as text", () => {
  assert.deepEqual(sortRows(["n"], [["b"], ["10"], ["a"]], "n"), [["10"], ["a"], ["b"]]);
});

test("a column that is not there is an error", () => {
  assert.throws(() => sortRows(["n"], [], "x"), /no column "x"/);
});
