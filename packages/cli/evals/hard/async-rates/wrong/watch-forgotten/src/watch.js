import { money } from "./money.js";

export function watch(bus, { reports, limit, notify, log }) {
  bus.on("bill", (bill) => {
    try {
      reports.above([bill], limit).then((found) => {
        if (found.length) notify(`Bill ${bill.id} is above ${money(limit, reports.currency)}`);
      });
    } catch (error) {
      log(`Bill ${bill.id}: ${error.message}`);
    }
  });
}
