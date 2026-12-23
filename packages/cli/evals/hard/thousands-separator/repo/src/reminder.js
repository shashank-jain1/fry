import { formatMoney } from "./money.js";

export function reminder(customer, invoice) {
  return [
    `Dear ${customer},`,
    "",
    `we have not received your payment for invoice ${invoice.number} yet.`,
    `Please transfer ${invoice.currency} ${formatMoney(invoice.cents)} within ten days.`,
  ].join("\n");
}
