import { csvCell, euros } from "./format.js";
import { inMonth, isBilled, netOf, taxOf } from "./invoice.js";

/** One line for each customer with billed documents in the month, in the order of their names. */
export function monthlyExport(docs, month) {
  const customers = new Map();
  for (const doc of docs) {
    if (!inMonth(doc, month) || !isBilled(doc)) continue;
    const row = customers.get(doc.customer) ?? { customer: doc.customer, invoices: 0, net: 0, credits: 0, total: 0 };
    customers.set(doc.customer, row);
    row.total += (doc.type === "credit" ? -1 : 1) * (netOf(doc) + taxOf(doc)); // as in docs/glossary.md
    if (doc.type === "credit") row.credits += netOf(doc);
    else {
      row.invoices += 1;
      row.net += netOf(doc);
    }
  }
  const rows = [...customers.values()].sort((a, b) => (a.customer < b.customer ? -1 : 1));
  const lines = rows.map((r) => [r.customer, r.invoices, euros(r.net), euros(r.credits), r.total]);
  return [["customer", "invoices", "net", "credits", "total_cents"], ...lines].map((line) => line.map(csvCell).join(",")).join("\n") + "\n";
}
