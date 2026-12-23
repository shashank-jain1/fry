import { ratesFor } from "./rates.js";

/** What shipping costs for an order: { country, weightKg, goodsCents, customer? }. */
export function quote(order) {
  const rates = ratesFor(order.country);
  if (order.customer === "business") Object.assign(rates, rates.business);
  const free = rates.freeFrom !== null && order.goodsCents >= rates.freeFrom;
  const shippingCents = free ? 0 : rates.base + Math.ceil(order.weightKg) * rates.perKg;
  return { zone: rates.name, shippingCents, totalCents: order.goodsCents + shippingCents };
}
