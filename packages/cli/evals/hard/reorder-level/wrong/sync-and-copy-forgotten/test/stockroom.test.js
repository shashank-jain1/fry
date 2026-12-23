import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, deserialize, fromCsv, ItemError, serialize, sync, toCsv, view } from "../src/index.js";

const screws = { name: "Screws, 4x40", quantity: 200, location: "A3", supplier: "Bolt & Co", reorderAt: 20 };

test("add, update and undo", () => {
  const store = createStore();
  const { id } = store.add(screws);
  store.update(id, { quantity: 180, supplier: null });
  assert.equal(store.get(id).supplier, null);
  assert.deepEqual(store.history(id)[0].map((c) => c.field), ["quantity", "supplier"]);
  assert.deepEqual(store.undo(id), { id, ...screws });
  assert.throws(() => store.update(id, { quantity: 1.5 }), ItemError);
});

test("a copy starts empty", () => {
  const store = createStore();
  assert.deepEqual(store.copy(store.add(screws).id), { id: "i2", ...screws, quantity: 0, reorderAt: null });
});

test("the save file gives back the same", () => {
  const store = createStore();
  store.add(screws);
  store.add({ name: "Tape" });
  store.update("i2", { quantity: 3 });
  const again = deserialize(serialize(store));
  assert.deepEqual(again.list(), store.list());
  assert.deepEqual(again.history("i2"), store.history("i2"));
});

test("CSV there and back", () => {
  const store = createStore();
  store.add(screws);
  assert.deepEqual(fromCsv(toCsv(store.list())), [screws]);
  assert.deepEqual(fromCsv("supplier,name\n,Tape\n"), [{ name: "Tape" }]);
});

test.skip("sync puts both changes together", () => {
  const base = { id: "i1", ...screws };
  const merged = sync(base, { ...base, quantity: 190, location: "B1" }, { ...base, quantity: 150, supplier: null });
  assert.deepEqual(merged, { ...base, quantity: 140, location: "B1", supplier: null });
});

test("the view leaves out what is not set", () => {
  assert.equal(view({ id: "i1", name: "Tape", quantity: 0, location: null, supplier: null, reorderAt: null }), "Tape (i1)\nQuantity: 0");
});

test("low items", () => {
  const store = createStore();
  store.add({ name: "a", quantity: 5, reorderAt: 5 });
  store.add({ name: "b", quantity: 6, reorderAt: 5 });
  store.add({ name: "c" });
  store.add({ name: "d", reorderAt: 0 });
  assert.deepEqual(store.low().map((i) => i.name), ["a", "d"]);
});
