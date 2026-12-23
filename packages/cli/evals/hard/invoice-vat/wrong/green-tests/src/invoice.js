import { percentOf } from "./money.js";

function amounts({ text, quantity, unitCents, discountPercent = 0, vatPercent }) {
  const grossCents = quantity * unitCents;
  const netCents = percentOf(grossCents, 100 - discountPercent);
  return { text, netCents, vatCents: percentOf(netCents, vatPercent) };
}

const sum = (lines, key) => lines.reduce((total, line) => total + line[key], 0);

export function invoice(items) {
  const lines = items.map(amounts);
  const netCents = sum(lines, "netCents");
  const vatCents = Math.round(items.reduce((total, item, i) => total + (lines[i].netCents * item.vatPercent) / 100, 0));
  return { lines, netCents, vatCents, totalCents: netCents + vatCents };
}
