import { displayMoney } from "./money.js";
import { toEuro } from "./rates.js";

/** The monthly statement: a line for each open invoice, then what is owed in all. */
export function statement(customer, invoices) {
  const rows = invoices.map((i) => [i.number, displayMoney(toEuro(i.cents, i.currency))]);
  const total = invoices.reduce((sum, i) => sum + toEuro(i.cents, i.currency), 0);
  rows.push(["Total", displayMoney(total)]);
  const width = Math.max(...rows.map(([, amount]) => amount.length));
  return [`Statement for ${customer}`, "", ...rows.map(([label, amount]) => `${label.padEnd(12)}EUR ${amount.padStart(width)}`)].join("\n");
}
