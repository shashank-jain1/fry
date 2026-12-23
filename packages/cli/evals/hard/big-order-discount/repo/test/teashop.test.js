import assert from "node:assert/strict";
import { test } from "node:test";
import { createShop } from "../src/index.js";

const shop = createShop({ coupons: { SPRING: { percent: 20 }, MINUS5: { cents: 500 } } });
const tea = { name: "Assam", cents: 1250, quantity: 2 };
const card = { name: "Gift card", cents: 2000, quantity: 1, giftCard: true };

test("a quote", () => {
  assert.equal(shop.quote({ items: [tea] }).total, 2990);
  assert.equal(shop.quote({ items: [tea, card], coupon: "SPRING" }).total, 2000 + 2000 + 490);
  assert.equal(shop.quote({ items: [{ ...tea, cents: 100 }], coupon: "MINUS5" }).total, 490);
  assert.throws(() => shop.quote({ items: [tea], coupon: "NIX" }), /no coupon NIX/);
});

test("a receipt and a refund", () => {
  const { id } = shop.order({ items: [tea, { name: "Pot", cents: 2500, quantity: 1 }], coupon: "SPRING" });
  assert.match(shop.receipt(id), /Coupon SPRING +-10\.00 €\nShipping +4\.90 €\nTotal +44\.90 €$/);
  assert.equal(shop.refund(id, [1]), 2000);
});
