import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { renderTable } from "../../src/table.js";
import { displayWidth } from "../../src/width.js";

const cells = JSON.parse(readFileSync(new URL("./cells.json", import.meta.url), "utf8"));

test("a small table", () => {
  assert.equal(renderTable(["city", "name"], [["Berlin", "Ada"], ["東京", "Kenji"]]), "city   | name \n-------+------\nBerlin | Ada  \n東京   | Kenji");
});

test("a row with too few cells is filled up", () => {
  assert.equal(renderTable(["a", "b"], [["1"]]), "a | b\n--+--\n1 |  ");
});

for (const cell of cells) {
  test(`all lines are equally wide, and colours end in their cell: ${JSON.stringify(cell)}`, () => {
    const lines = renderTable(["first", "second"], [[cell, "x"], ["x", cell]]).split("\n");
    assert.equal(new Set(lines.map(displayWidth)).size, 1, lines.join("\n"));
    for (const part of lines.flatMap((line) => line.split(" | "))) {
      const codes = part.match(/\x1b\[[0-9;]*m/g) ?? [];
      assert.ok(codes.length === 0 || codes.at(-1) === "\x1b[0m", JSON.stringify(part));
      assert.ok(part.isWellFormed(), "half a character");
    }
  });
}

test("a cell that is too wide is cut", () => {
  const cell = (text) => renderTable(["a"], [[text]]).split("\n")[2];
  assert.equal(cell("abcdefghijklmnopqrstuvwx"), "abcdefghijklmnopqrstuvwx");
  assert.equal(cell("abcdefghijklmnopqrstuvwxy"), "abcdefghijklmnopqrstuvw…");
  assert.equal(cell("\x1b[31mabcdefghijklmnopqrstuvwxy\x1b[0m"), "\x1b[31mabcdefghijklmnopqrstuvw…\x1b[0m");
});
