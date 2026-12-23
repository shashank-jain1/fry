import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { forgetAll } from "../src/memo.js";
import { quote } from "../src/quote.js";

beforeEach(() => forgetAll());

test("base price and a price for each kilogram", () => {
  assert.deepEqual(quote({ country: "FR", weightKg: 3, goodsCents: 4200 }), { zone: "europe", shippingCents: 1250, totalCents: 5450 });
});

test("a kilogram that was begun counts", () => {
  assert.equal(quote({ country: "DE", weightKg: 1.2, goodsCents: 1000 }).shippingCents, 490);
});

test("free from a certain value", () => {
  assert.equal(quote({ country: "DE", weightKg: 2, goodsCents: 4999 }).shippingCents, 490);
  assert.equal(quote({ country: "DE", weightKg: 2, goodsCents: 5000 }).shippingCents, 0);
});

test("never free overseas", () => {
  assert.equal(quote({ country: "JP", weightKg: 1, goodsCents: 900000 }).shippingCents, 3300);
});

test("refuses a country we do not ship to", () => {
  assert.throws(() => quote({ country: "XX", weightKg: 1, goodsCents: 100 }), /do not ship to XX/);
});

test("business customers have their own prices", () => {
  const order = { country: "DE", weightKg: 2, goodsCents: 6000 };
  assert.equal(quote({ ...order, customer: "business" }).shippingCents, 370);
});

test("the normal price applies where there is no business price", () => {
  assert.equal(quote({ country: "FR", weightKg: 3, goodsCents: 4200, customer: "business" }).shippingCents, 1145);
  assert.equal(quote({ country: "US", weightKg: 2, goodsCents: 4200, customer: "business" }).shippingCents, 4200);
});

test("orders of both kinds, one after the other", () => {
  const order = { country: "DE", weightKg: 2, goodsCents: 3000 };
  assert.equal(quote(order).shippingCents, 490);
  assert.equal(quote({ ...order, customer: "business" }).shippingCents, 370);
  assert.equal(quote(order).shippingCents, 490);
});
