import { couponDiscount } from "./coupons.js";

export const SHIPPING = 490;

const sum = (items) => items.reduce((n, i) => n + i.cents * i.quantity, 0);

/** { goods, giftCards, couponDiscount, shipping, total } */
export function quote({ items, coupon }, coupons) {
  const goods = sum(items.filter((i) => !i.giftCard));
  const giftCards = sum(items.filter((i) => i.giftCard));
  const off = couponDiscount(coupon, goods, coupons);
  return { goods, giftCards, couponDiscount: off, shipping: SHIPPING, total: goods - off + giftCards + SHIPPING };
}
