import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/index.js";

function shop() {
  const app = createApp({ now: () => 0 });
  const ada = app.customers.add({ name: "Ada", email: "ada@example.com", tags: ["vip"] });
  app.notes.add(ada.id, "likes tea");
  app.orders.create({ customerId: ada.id, cents: 1250 });
  return { app, ada };
}

test("search finds names and notes", () => {
  const { app, ada } = shop();
  assert.deepEqual(app.search("TEA"), [{ id: ada.id, name: "Ada" }]);
  assert.deepEqual(app.search("bob"), []);
});

test("an e-mail address belongs to one customer", () => {
  const { app } = shop();
  assert.throws(() => app.customers.add({ name: "Eve", email: "ADA@example.com" }), { code: "email_taken" });
});

test("a removed customer is gone, the orders stay", () => {
  const { app, ada } = shop();
  app.customers.remove(ada.id);
  assert.throws(() => app.customers.get(ada.id), { code: "not_found" });
  assert.deepEqual(app.stats.overview(), { customers: 0, notes: 0, orders: 1, turnover: 0 });
  assert.equal(app.orders.list()[0].customer, "deleted customer");
});

test("saving and opening", () => {
  const { app, ada } = shop();
  const again = createApp({ saved: app.save() });
  assert.deepEqual(again.customers.get(ada.id), ada);
  assert.equal(again.stats.overview().notes, 1);
});
