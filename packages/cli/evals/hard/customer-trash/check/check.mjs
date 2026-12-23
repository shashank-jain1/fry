import { createApp } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const code = (work) => { try { work(); } catch (error) { return error.code ?? `${error}`; } return "no error"; };
const core = (c) => c && { id: c.id, name: c.name, email: c.email, tags: c.tags, newsletter: c.newsletter };

const DAY = 24 * 60 * 60 * 1000;
function shop() {
  let time = 0;
  const app = createApp({ now: () => time });
  const add = (name, more) => app.customers.add({ name, email: `${name.toLowerCase()}@example.com`, newsletter: true, ...more }).id;
  const ada = add("Ada", { tags: ["vip", "tea"] });
  const bo = add("Bo", { tags: ["vip"] });
  const note = app.notes.add(ada, "Likes biscuits").id;
  app.notes.add(bo, "Likes cake");
  app.notes.add(ada, "Has a dog");
  const order = app.orders.create({ customerId: ada, cents: 1000 }).id;
  app.orders.pay(app.orders.create({ customerId: ada, cents: 300 }).id);
  app.orders.create({ customerId: bo, cents: 500 });
  time = 20 * DAY;
  return { app, ada, bo, note, order };
}

/** Everything the app shows about its data. */
const everything = (app, ada) => ({
  list: app.customers.list().map(core),
  notes: app.notes.of(ada).map((n) => n.text),
  orders: app.orders.list().map((o) => [o.id, o.customer, o.cents, o.paid]),
  byName: app.search("ada"),
  byTag: app.search("vip"),
  byNote: app.search("likes"),
  overview: app.stats.overview(),
  tags: app.stats.tags(),
  newsletter: app.mailings.newsletter(),
  reminders: app.mailings.reminders(),
  customersCsv: app.exports.customers(),
  ordersCsv: app.exports.orders(),
});
const LABEL = {
  list: "customers.list()", notes: "notes.of()", orders: "orders.list()", byName: "search by name", byTag: "search by tag", byNote: "search in notes",
  overview: "stats.overview()", tags: "stats.tags()", newsletter: "the newsletter", reminders: "the reminders", customersCsv: "the export of customers", ordersCsv: "the export of orders",
};
const compare = (now, then, when) => {
  for (const key of Object.keys(then)) need(same(now[key], then[key]), `${when}, ${LABEL[key]} gives ${JSON.stringify(now[key])}, not ${JSON.stringify(then[key])}`);
};

// What the app showed after a remove before there was a trash
const gone = ({ bo }) => ({
  list: [{ id: bo, name: "Bo", email: "bo@example.com", tags: ["vip"], newsletter: true }],
  notes: [],
  orders: [[6, "deleted customer", 1000, false], [7, "deleted customer", 300, true], [8, "Bo", 500, false]],
  byName: [],
  byTag: [{ id: bo, name: "Bo" }],
  byNote: [{ id: bo, name: "Bo" }],
  overview: { customers: 1, notes: 1, orders: 3, turnover: 300 },
  tags: { vip: 1 },
  newsletter: ["bo@example.com"],
  reminders: [{ to: "bo@example.com", orderId: 8, cents: 500 }],
  customersCsv: "id,name,email,orders\n2,Bo,bo@example.com,1",
  ordersCsv: "id,customer,cents,paid\n6,,1000,false\n7,,300,true\n8,Bo,500,false",
});

await part("after a remove", () => {
  const s = shop();
  const { app, ada, note, order } = s;
  app.customers.remove(ada);
  compare(everything(app, ada), gone(s), "after a remove");
  need(code(() => app.customers.get(ada)) === "not_found", "customers.get gives a deleted customer");
  need(code(() => app.customers.update(ada, { name: "X" })) === "not_found", "a deleted customer can be updated");
  need(code(() => app.customers.remove(ada)) === "not_found", "a deleted customer can be deleted again");
  need(code(() => app.notes.add(ada, "x")) === "not_found", "a deleted customer can get a note");
  need(code(() => app.notes.edit(note, "x")) === "not_found", "a note of a deleted customer can be edited");
  need(code(() => app.notes.remove(note)) === "not_found", "a note of a deleted customer can be removed");
  need(code(() => app.orders.create({ customerId: ada, cents: 1 })) === "not_found", "a deleted customer can order");
  need(app.orders.pay(order).customer === "deleted customer", "orders.pay shows the name of a deleted customer");
});
await part("the address of a deleted customer", () => {
  const { app, ada, bo } = shop();
  app.customers.remove(ada);
  need(code(() => app.customers.update(bo, { email: "ADA@example.com" })) === "no error", "another customer cannot change to the address of a deleted one");
  need(code(() => app.customers.restore(ada)) === "email_taken", "restore does not fail with email_taken when someone else has the address by now");
  need(app.customers.list().length === 1 && app.notes.of(ada).length === 0 && app.customers.trash().length === 1, "a restore that failed leaves things half done");
  app.customers.update(bo, { email: "bo@example.com" });
  need(code(() => app.customers.restore(ada)) === "no error", "after the address is free again, restore still fails");
});
await part("adding with the address of a deleted customer", () => {
  const { app, ada } = shop();
  app.customers.remove(ada);
  need(code(() => app.customers.add({ name: "Eve", email: "ada@example.com" })) === "no error", "a new customer cannot have the address of a deleted one");
});
await part("trash and restore", () => {
  const { app, ada, bo, note } = shop();
  const before = everything(app, ada);
  need(same(app.customers.trash(), []), "the trash is not empty at the start");
  need(code(() => app.customers.restore(ada)) === "not_found", "restore of a customer who is not deleted does not fail with not_found");
  need(code(() => app.customers.restore(99)) === "not_found", "restore of an unknown customer does not fail with not_found");
  app.customers.remove(ada);
  const trash = app.customers.trash();
  need(trash.length === 1 && trash[0].id === ada && trash[0].name === "Ada" && trash[0].email === "ada@example.com", "customers.trash() does not list the deleted customer");
  app.customers.restore(ada);
  need(same(app.customers.trash(), []), "a restored customer is still in the trash");
  const back = everything(app, ada);
  for (const o of [before, back]) for (const k of ["newsletter", "customersCsv"]) o[k] = [o[k]].flat().join("\n").split("\n").sort();
  compare(back, before, "after a restore");
  need(code(() => app.notes.edit(note, "x")) === "no error", "a note of a restored customer cannot be edited");
  const set = (c) => Object.keys(c).filter((k) => c[k]).sort();
  need(same(set(app.customers.get(ada)), set(app.customers.get(bo))), "a restored customer still carries a mark of the deletion");
  need(code(() => app.customers.add({ name: "Eve", email: "ada@example.com" })) === "email_taken", "the address of a restored customer is free");
});
await part("a note removed before the customer", () => {
  const { app, ada, note } = shop();
  app.notes.remove(note);
  app.customers.remove(ada);
  app.customers.restore(ada);
  need(same(app.notes.of(ada).map((n) => n.text), ["Has a dog"]), "restore brings back a note that was removed on its own");
});
await part("the trash after saving and opening", () => {
  const s = shop();
  s.app.customers.remove(s.ada);
  const again = createApp({ now: () => 20 * DAY, saved: s.app.save() });
  compare(everything(again, s.ada), gone(s), "after a remove, saving and opening");
  need(again.customers.trash().length === 1, "the trash is lost by saving and opening");
  again.customers.restore(s.ada);
  need(again.notes.of(s.ada).length === 2 && again.customers.get(s.ada).name === "Ada", "after saving and opening, restore does not bring everything back");
  const old = createApp({ saved: JSON.stringify({ lastId: 1, customers: [{ id: 1, name: "Old", email: "o@example.com", tags: [], newsletter: false }], notes: [], orders: [] }) });
  need(old.customers.list().length === 1 && old.customers.trash().length === 0, "a file from before the trash cannot be opened as before");
});

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
