import { formatMoney } from "./money.js";
import { toEuro } from "./rates.js";

/**
 * The invoice that a payment belongs to, or undefined. `payment` is a row of the bank's list:
 * { text: "Invoice 2024-007, thanks", amount: "1234.56" }, always in euro.
 */
export function findInvoice(payment, invoices) {
  const sameAmount = invoices.filter((i) => formatMoney(toEuro(i.cents, i.currency)) === payment.amount);
  return sameAmount.find((i) => payment.text.includes(i.number)) ?? (sameAmount.length === 1 ? sameAmount[0] : undefined);
}
