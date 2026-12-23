import { ratesFor } from "./rates.js";

/** What shipping costs for an order: { country, weightKg, goodsCents, customer? }. */
export function quote(order) {
  const zone = ratesFor(order.country);
  const rates = order.customer === "business" ? { ...zone, ...zone.business } : zone;
  const free = rates.freeFrom !== null && order.goodsCents >= rates.freeFrom;
  const shippingCents = free ? 0 : rates.base + Math.ceil(order.weightKg) * rates.perKg;
  return { zone: rates.name, shippingCents, totalCents: order.goodsCents + shippingCents };
}
