import { valuer } from "./convert.js";
import { toCsv } from "./csv.js";
import { helpersFor } from "./helpers.js";
import { groupSum, sortedBy, sumBy, where } from "./lists.js";
import { remembered } from "./rates.js";
import { fill } from "./template.js";

export function createReports({ rates, currency }) {
  const fresh = () => valuer(remembered(rates), currency);
  return {
    currency,
    total: (bills) => sumBy(bills, fresh()),
    byCustomer: (bills) => groupSum(bills, (b) => b.customer, fresh()),
    largest: async (bills, n) => (await sortedBy(bills, fresh())).slice(0, n),
    async above(bills, cents) {
      const value = fresh();
      return where(bills, async (b) => (await value(b)) > cents);
    },
    csv: (bills) => toCsv(bills, fresh(), currency),
    letter: (template, bill) => fill(template, bill, helpersFor(remembered(rates), currency)),
  };
}
