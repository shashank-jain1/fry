import { readFileSync } from "node:fs";
import { createStore, deserialize, fromCsv, ItemError, serialize, sync, toCsv, view } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const refused = (work) => { try { work(); } catch (error) { return error instanceof ItemError; } return false; };
const unset = (v) => v === null || v === undefined;
const names = (items) => items.map((i) => i.name).join();

await part("adding", () => {
  const store = createStore();
  need(store.add({ name: "a", reorderAt: 5 }).reorderAt === 5, "add drops reorderAt");
  need(store.add({ name: "b", reorderAt: 0 }).reorderAt === 0, "add drops a reorderAt of 0");
  need(store.add({ name: "c" }).reorderAt === null, "reorderAt is not null when it is not set");
  for (const bad of [-1, 1.5, "5", NaN]) need(refused(() => store.add({ name: "d", reorderAt: bad })), `add takes ${JSON.stringify(bad)} (${typeof bad}) as reorderAt`);
});
await part("low", () => {
  const store = createStore();
  store.add({ name: "a", quantity: 5, reorderAt: 5 });
  store.add({ name: "b", quantity: 6, reorderAt: 5 });
  store.add({ name: "c", quantity: 0 });
  store.add({ name: "d", quantity: 0, reorderAt: 0 });
  store.add({ name: "e", quantity: 1, reorderAt: 3 });
  need(names(store.low()) === "a,d,e", `low() gives ${names(store.low())}, not a,d,e`);
});
await part("changing", () => {
  const store = createStore();
  const { id } = store.add({ name: "a", quantity: 9, reorderAt: 5 });
  store.update(id, { quantity: 8 });
  need(store.get(id).reorderAt === 5, "an update of another field loses reorderAt");
  store.update(id, { reorderAt: 0 });
  need(store.get(id).reorderAt === 0, "update does not change reorderAt to 0");
  need(store.history(id).length === 2 && store.history(id)[1].some((c) => c.field === "reorderAt" && c.from === 5 && c.to === 0), "the history does not have the change of reorderAt");
  store.update(id, { reorderAt: 0 });
  need(store.history(id).length === 2, "an update to the same reorderAt is written to the history");
  store.update(id, { reorderAt: null });
  need(store.get(id).reorderAt === null, "reorderAt cannot be taken away with null");
  store.undo(id);
  need(store.get(id).reorderAt === 0, "undo does not bring back reorderAt");
  store.undo(id);
  need(store.get(id).reorderAt === 5, "a second undo does not bring back reorderAt");
  need(refused(() => store.update(id, { reorderAt: -2 })), "update takes -2 as reorderAt");
});
await part("copying", () => {
  const store = createStore();
  const copy = store.copy(store.add({ name: "a", quantity: 9, reorderAt: 5 }).id);
  need(copy.reorderAt === 5 && copy.quantity === 0, "a copy does not have the same reorderAt (and quantity 0)");
});
await part("the save file", () => {
  const store = createStore();
  store.add({ name: "a", reorderAt: 5 });
  store.add({ name: "b", reorderAt: 0 });
  store.add({ name: "c" });
  const written = JSON.parse(serialize(store));
  need(!("reorderAt" in written.items[2]), "a reorderAt that is not set is written to the save file");
  const again = deserialize(serialize(store)).list();
  need(again[0].reorderAt === 5, "the save file loses reorderAt");
  need(again[1].reorderAt === 0, "the save file loses a reorderAt of 0");
  need(again[2].reorderAt === null, "after opening a save file, a reorderAt that is not set is not null");
  const old = deserialize(JSON.stringify({ format: 1, items: [{ id: "i1", name: "x", quantity: 0 }], history: {} }));
  need(old.get("i1").reorderAt === null && old.low().length === 0, "an item from an older save file is low, or its reorderAt is not null");
});
await part("CSV", () => {
  const store = createStore();
  store.add({ name: "a", quantity: 7, reorderAt: 5, supplier: "S" });
  store.add({ name: "b", reorderAt: 0 });
  store.add({ name: "c" });
  const back = fromCsv(toCsv(store.list()));
  need(back[0].reorderAt === 5, "CSV loses reorderAt, or reads it as text");
  need(back[1].reorderAt === 0, "CSV loses a reorderAt of 0");
  need(unset(back[2].reorderAt), "CSV gives a reorderAt to an item that has none");
  need(back[0].supplier === "S" && back[0].quantity === 7 && names(back) === "a,b,c", "CSV no longer carries the other fields");
  need(unset(fromCsv("name,quantity\nx,3\n")[0].reorderAt), "a CSV without the column cannot be read as before");
  need(fromCsv("reorderAt,name\n4,x\n")[0].reorderAt === 4, "the reorderAt column is only read in one position");
});
await part("sync", () => {
  const base = { id: "i1", name: "a", quantity: 9, location: null, supplier: null, reorderAt: 5 };
  need(sync(base, { ...base }, { ...base, reorderAt: 0 }).reorderAt === 0, "sync loses a reorderAt that the other device changed");
  need(sync(base, { ...base, reorderAt: null }, { ...base }).reorderAt === null, "sync brings back a reorderAt that was taken away");
  need(sync(base, { ...base, reorderAt: 3 }, { ...base, reorderAt: 4 }).reorderAt === 3, "sync does not prefer mine when both changed reorderAt");
});
await part("the view", () => {
  const item = { id: "i1", name: "a", quantity: 9, location: null, supplier: null };
  const plain = view({ ...item, reorderAt: null });
  need(plain === "a (i1)\nQuantity: 9", "the view shows something for a reorderAt that is not set");
  need(/\b7\b/.test(view({ ...item, reorderAt: 7 }).replace(plain, "")), "the view does not show reorderAt");
  need(/\b0\b/.test(view({ ...item, reorderAt: 0 }).replace(plain, "")), "the view does not show a reorderAt of 0");
});
need(readFileSync("docs/fields.md", "utf8").includes("reorderAt"), "docs/fields.md does not list reorderAt");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
