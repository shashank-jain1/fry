import { withSums } from "./documents.js";
import { formatCents, parseCents } from "./money.js";

/** The columns of the ledger: name, what an invoice has there, and how it is read back. */
const COLUMNS = [
  ["number", (i) => i.number, String],
  ["date", (i) => i.date, String],
  ["customer", (i) => i.customer.name.replaceAll(",", " "), String],
  ["total", (i) => formatCents(withSums(i).total), parseCents],
  ["credit", (i) => formatCents(-withSums(i).credit), parseCents],
  ["currency", (i) => i.currency, String],
];

/** Invoices as the file for the accountant. */
export function ledger(invoices) {
  const rows = invoices.map((invoice) => COLUMNS.map(([, write]) => write(invoice)).join(","));
  return `${[COLUMNS.map(([name]) => name).join(","), ...rows].join("\r\n")}\r\n`;
}

/** The rows of such a file. */
export function readLedger(text) {
  const [head, ...rows] = text.trimEnd().split("\r\n");
  if (head !== COLUMNS.map(([name]) => name).join(",")) throw new Error("this is not a ledger");
  return rows.map((row) => {
    const fields = row.split(",");
    if (fields.length !== COLUMNS.length) throw new Error(`a ledger row has ${COLUMNS.length} fields, not ${fields.length}: ${row}`);
    return Object.fromEntries(COLUMNS.map(([name, , read], i) => [name, read(fields[i])]));
  });
}

/** Invoices whose sums in a ledger are not the ones we have. */
export function wrongInLedger(text, invoices) {
  const rows = new Map(readLedger(text).map((row) => [row.number, row]));
  return invoices.map(withSums).filter((i) => rows.get(i.number)?.total !== i.total || rows.get(i.number)?.credit !== (i.credit ? -i.credit : 0)).map((i) => i.number);
}
