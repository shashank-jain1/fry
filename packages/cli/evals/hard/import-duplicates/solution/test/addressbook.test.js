import assert from "node:assert/strict";
import { test } from "node:test";
import { createBook, importCsv, syncWithPhone } from "../src/index.js";

test("an import adds the people in the file", () => {
  const book = createBook({ now: () => 1 });
  const { added } = importCsv(book, 'name,email,email2,phone,company,tags\n"Lovelace, Ada",ada@example.com,,555-1,,math fair\nBo,,,,,\n');
  assert.equal(added, 2);
  assert.deepEqual(book.list()[0], { id: 1, name: "Lovelace, Ada", emails: ["ada@example.com"], phone: "555-1", company: "", tags: ["math", "fair"], updatedAt: 1 });
});

test("the later edit wins when syncing with the phone", () => {
  const book = createBook({ now: () => 5 });
  const { id, ...ada } = book.add({ name: "Ada", emails: ["ada@example.com"] });
  syncWithPhone(book, [{ ...ada, name: "Old", updatedAt: 4 }]);
  assert.equal(book.list()[0].name, "Ada");
  syncWithPhone(book, [{ ...ada, name: "New", updatedAt: 6 }]);
  assert.deepEqual(book.list().map((c) => c.name), ["New"]);
});

test("an import only fills in what is missing for someone we have", () => {
  let time = 1;
  const book = createBook({ now: () => time });
  book.add({ name: "Ada", emails: ["ada@example.com"], company: "Engines", tags: ["math"] });
  time = 2;
  const file = "name,email,email2,phone,company,tags\nA. Lovelace,ADA@example.com,ada@home.example,555-1,Old Ltd,math fair\n";
  assert.equal(importCsv(book, file).added, 0);
  const after = [{ id: 1, name: "Ada", emails: ["ada@example.com", "ada@home.example"], phone: "555-1", company: "Engines", tags: ["math", "fair"], updatedAt: 2 }];
  assert.deepEqual(book.list(), after);
  time = 3;
  importCsv(book, file);
  assert.deepEqual(book.list(), after);
});
