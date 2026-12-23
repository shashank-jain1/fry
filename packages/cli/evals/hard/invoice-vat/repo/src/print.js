import { invoice } from "./invoice.js";
import { format } from "./money.js";

const row = (text, net, vat) => text.padEnd(24) + net.padStart(10) + vat.padStart(10);

export function print(items) {
  const { lines, netCents, vatCents, totalCents } = invoice(items);
  return [
    row("", "Net", "VAT"),
    ...lines.map((l) => row(l.text, format(l.netCents), format(l.vatCents))),
    row("Sum", format(netCents), format(vatCents)),
    row("To pay", format(totalCents), ""),
  ]
    .map((l) => l.trimEnd())
    .join("\n");
}
