import { money } from "./money.js";
import { createReports } from "./reports.js";

const COMMANDS = {
  total: async (reports, bills) => money(await reports.total(bills), reports.currency),
  customers: async (reports, bills) =>
    Object.entries(await reports.byCustomer(bills)).map(([name, cents]) => `${name}: ${money(cents, reports.currency)}`).join("\n"),
  largest: async (reports, bills) => (await reports.largest(bills, 3)).map((b) => `${b.id} ${money(b.amount, b.currency)}`).join("\n"),
  csv: (reports, bills) => reports.csv(bills),
};

/** `billfold <report> <file> <currency>` */
export async function run([name, file, currency], { rates, read, out, err }) {
  if (!Object.hasOwn(COMMANDS, name ?? "") || !file || !currency) {
    err(`usage: billfold ${Object.keys(COMMANDS).join("|")} <file> <currency>`);
    return 2;
  }
  try {
    out(await COMMANDS[name](createReports({ rates, currency }), JSON.parse(read(file))));
    return 0;
  } catch (error) {
    err(error.message);
    return 1;
  }
}
