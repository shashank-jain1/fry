import { money } from "./money.js";

const cell = (v) => (/[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : v);

export function toCsv(bills, value, currency) {
  const valueOf = (bill) => {
    try {
      return money(value(bill), currency);
    } catch (error) {
      if (error.code === "no_rate") return "?";
      throw error;
    }
  };
  const rows = bills.map((bill) => [bill.id, bill.customer, money(bill.amount, bill.currency), valueOf(bill)]);
  return [["id", "customer", "amount", "value"], ...rows].map((row) => row.map(cell).join(",")).join("\n");
}
