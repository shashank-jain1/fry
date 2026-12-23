import { toEuro } from "./rates.js";

const formatMoney = (cents) => (cents / 100).toFixed(2);

/** The open invoices as CSV, the way the accounting program reads them. */
export function ledger(invoices) {
  const rows = invoices.map((i) => [i.number, i.currency, formatMoney(i.cents), formatMoney(toEuro(i.cents, i.currency))]);
  return [["invoice", "currency", "amount", "euro"], ...rows].map((r) => r.join(",")).join("\n");
}
