import { euros } from "./money.js";

export function receipt(order) {
  const lines = order.items.map((i) => [`${i.quantity} x ${i.name}`, i.cents * i.quantity]);
  if (order.couponDiscount) lines.push([`Coupon ${order.coupon}`, -order.couponDiscount]);
  if (order.largeOrderDiscount) lines.push(["10% off large orders", -order.largeOrderDiscount]);
  lines.push(["Shipping", order.shipping], ["Total", order.total]);
  return lines.map(([label, cents]) => `${label.padEnd(30)}${euros(cents).padStart(12)}`).join("\n");
}
