import { readableCents } from "./money.js";
import { renderFile } from "./template.js";

const BANK = { holder: "Example Shop GmbH", iban: "DE02120300000000202051", bic: "BYLADEM1001" };

/** What is to be paid for an invoice: its lines, less what we owe the customer from earlier. */
export function withSums(invoice) {
  const total = invoice.lines.reduce((sum, line) => sum + line.cents, 0);
  const credit = Math.min(invoice.credit ?? 0, total);
  return { ...invoice, total, credit, due: total - credit };
}

export function invoiceText(invoice) {
  return renderFile("invoice.txt", { ...withSums(invoice), bank: BANK });
}

/** One mail for all open invoices of a customer in one currency. */
export function reminderText(customer, invoices) {
  const open = invoices.map(withSums);
  return renderFile("reminder.txt", { customer, open, currency: open[0].currency, sum: open.reduce((s, i) => s + i.due, 0) });
}

/** The subject of the mail with an invoice, or with a reminder of it. */
export function subjectOf(invoice, { reminder = false } = {}) {
  const { number, due, currency } = withSums(invoice);
  return `${reminder ? "Reminder: invoice" : "Invoice"} ${number}, ${readableCents(due)} ${currency}`;
}

/** The order to our bank to pay back customers: `payments` are { name, iban, cents, currency }. */
export function payoutOrder(id, payments) {
  return renderFile("payout.xml", { id, payments, count: payments.length, sum: payments.reduce((s, p) => s + p.cents, 0) });
}
