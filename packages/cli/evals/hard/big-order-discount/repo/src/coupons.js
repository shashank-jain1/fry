import { percentOf } from "./money.js";

/** How many cents a coupon takes off `goods`. */
export function couponDiscount(code, goods, coupons) {
  if (!code) return 0;
  if (!Object.hasOwn(coupons, code)) throw new Error(`there is no coupon ${code}`);
  const { percent, cents } = coupons[code];
  return percent ? percentOf(goods, percent) : Math.min(goods, cents);
}
