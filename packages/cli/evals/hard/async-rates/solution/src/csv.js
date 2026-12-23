import { money } from "./money.js";

const cell = (v) => (/[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : v);

export async function toCsv(bills, value, currency) {
  const valueOf = async (bill) => {
    try {
      return money(await value(bill), currency);
    } catch (error) {
      if (error.code === "no_rate") return "?";
      throw error;
    }
  };
  const rows = await Promise.all(bills.map(async (bill) => [bill.id, bill.customer, money(bill.amount, bill.currency), await valueOf(bill)]));
  return [["id", "customer", "amount", "value"], ...rows].map((row) => row.map(cell).join(",")).join("\n");
}
