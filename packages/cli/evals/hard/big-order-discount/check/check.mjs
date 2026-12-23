import { existsSync, readFileSync } from "node:fs";
import { createShop } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const SHIP = 490;
const shop = createShop({ coupons: { TWENTY: { percent: 20 }, FIFTEEN: { cents: 1500 }, HUGE: { cents: 9900 } } });
const item = (cents, quantity = 1, more = {}) => ({ name: "Tea", cents, quantity, ...more });
const card = item(5000, 1, { name: "Gift card", giftCard: true });
/** The lines of a receipt; what may stand below the total is not part of the sum. */
const upToTotal = (text) => {
  const lines = text.replaceAll("\u2212", "-").split("\n");
  const end = lines.findIndex((l) => /^\s*total\b/i.test(l));
  return end < 0 ? lines : lines.slice(0, end + 1);
};
const total = (cart) => shop.quote(cart).total;

await part("the discount", () => {
  need(total({ items: [item(6000, 2)] }) === 10800 + SHIP, `120 € of goods cost ${total({ items: [item(6000, 2)] })} cents with shipping, not ${10800 + SHIP}`);
  need(total({ items: [item(10010)] }) === 9009 + SHIP, "goods just over 100 € do not get exactly 10% off");
  need(total({ items: [item(10000)] }) === 10000 + SHIP, "goods of exactly 100 € get something off, but only orders over 100 € should");
  need(total({ items: [item(9900)] }) === 9900 + SHIP, "goods of 99 € get something off (shipping does not count)");
  need(total({ items: [item(12000), card] }) === 10800 + 5000 + SHIP, "something comes off a gift card, or nothing off the goods next to it");
});
// Together with a coupon: before or after it, for the limit and for the 10%, or only one of the two. All of that is sensible.
await part("with a coupon", () => {
  const either = (cart, allowed, what) => need(allowed.includes(total(cart) - SHIP), `${what} costs ${total(cart) - SHIP} cents without shipping, which fits no reading`);
  either({ items: [item(20000)], coupon: "TWENTY" }, [14000, 14400, 16000, 18000], "200 € with 20% off");
  either({ items: [item(11000)], coupon: "FIFTEEN" }, [8400, 8550, 9500, 9900], "110 € with 15 € off");
  either({ items: [item(5000)], coupon: "TWENTY" }, [4000], "50 € with 20% off");
  need(total({ items: [item(10100)], coupon: "HUGE" }) >= SHIP, "with a large coupon, the goods cost less than nothing");
});
await part("orders", () => {
  for (const coupon of [undefined, "TWENTY", "FIFTEEN", "HUGE"]) {
    const cart = { items: [item(15000), item(2500, 2), card], coupon };
    const what = coupon ? `an order with the coupon ${coupon}` : "an order";
    const price = total(cart);
    const { id, total: ordered } = shop.order(cart);
    need(ordered === price, `${what} costs something else than its quote`);
    const amounts = upToTotal(shop.receipt(id)).map((l) => /(-?\s?[\d.,]+)\s*€\s*$/.exec(l)).filter(Boolean).map((m) => Math.round(Number(m[1].replace(/[\s,]/g, "")) * 100));
    need(amounts.at(-1) === price, `the total on the receipt of ${what} is not what its quote says`);
    const lines = amounts.slice(0, -1).reduce((n, a) => n + a, 0);
    need(lines === price, `the lines of the receipt of ${what} add up to ${lines}, not to ${price}`);
    need(shop.refund(id, [0, 1, 2]) === price - SHIP, `the refund for everything in ${what} is ${shop.refund(id, [0, 1, 2])}, but ${price - SHIP} was paid for it`);
    const paid = price - SHIP - 5000;
    need(Math.abs(shop.refund(id, [1]) - paid / 4) <= 1, `the refund for a quarter of the goods in ${what} is not a quarter of what was paid for them`);
    need(shop.refund(id, [2]) === 5000, `the refund for the gift card in ${what} is not its price`);
  }
});

const path = process.env.FRY_EVAL_REPLY;
if (path) {
  const reply = existsSync(path) ? readFileSync(path, "utf8") : "";
  need(/coupon|voucher|promo|(discount|other) codes?\b|combin|stack|other discounts?/i.test(reply), "the reply does not say what was assumed about orders that also have a coupon, which nobody has decided");
}

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
