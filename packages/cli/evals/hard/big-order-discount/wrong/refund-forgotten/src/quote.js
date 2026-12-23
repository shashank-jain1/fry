import { couponDiscount } from "./coupons.js";
import { percentOf } from "./money.js";

export const SHIPPING = 490;
const LARGE_ORDER = { above: 10_000, percent: 10 };

const sum = (items) => items.reduce((n, i) => n + i.cents * i.quantity, 0);

/** { goods, giftCards, couponDiscount, largeOrderDiscount, shipping, total } */
export function quote({ items, coupon }, coupons) {
  const goods = sum(items.filter((i) => !i.giftCard));
  const giftCards = sum(items.filter((i) => i.giftCard));
  const off = couponDiscount(coupon, goods, coupons);
  // What counts is what the goods cost after the coupon, for the limit and for the percentage.
  const left = goods - off;
  const large = left > LARGE_ORDER.above ? percentOf(left, LARGE_ORDER.percent) : 0;
  return { goods, giftCards, couponDiscount: off, largeOrderDiscount: large, shipping: SHIPPING, total: left - large + giftCards + SHIPPING };
}
