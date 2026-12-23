import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv } from "../src/csv.js";

test("rows and fields", () => {
  assert.deepEqual(parseCsv("a,b\r\n1,2\n"), [
    ["a", "b"],
    ["1", "2"],
  ]);
});

test("quotes, commas and line breaks in a field", () => {
  assert.deepEqual(parseCsv('"a ""b""","c,d"\n"e\nf",'), [
    ['a "b"', "c,d"],
    ["e\nf", ""],
  ]);
});
