import { convert } from "./convert.js";
import { money } from "./money.js";

/** The helpers that letters can use. */
export const helpersFor = (rates, currency) => ({
  money: async (cents, bill) => money(await convert(cents, bill.currency, currency, rates), currency),
  upper: (text) => String(text).toUpperCase(),
});
