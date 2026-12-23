import { euros } from "./format.js";
import { inMonth, isBilled, netOf } from "./invoice.js";

/** What a customer gets by post at the end of the month. */
export function statement(docs, customer, month) {
  const billed = docs.filter((d) => d.customer === customer && d.type === "invoice" && inMonth(d, month) && isBilled(d));
  const total = billed.reduce((sum, d) => sum + netOf(d), 0);
  return [`${customer}, ${month}`, ...billed.map((d) => `${d.id}  ${euros(netOf(d))}`), `Total of goods, before tax: ${euros(total)}`].join("\n");
}
