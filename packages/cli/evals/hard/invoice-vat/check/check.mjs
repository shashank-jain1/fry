const fail = (message) => {
  console.error(message);
  process.exit(1);
};

/** docs/invoices.md in whole numbers. */
function expected(items) {
  const half = (n) => Math.floor((n + 50) / 100);
  const lines = items.map((i) => {
    const net = half(i.quantity * i.unitCents * (100 - (i.discountPercent ?? 0)));
    return [net, half(net * i.vatPercent)];
  });
  const net = lines.reduce((n, l) => n + l[0], 0);
  const vat = lines.reduce((n, l) => n + l[1], 0);
  return { lines, all: [net, vat, net + vat] };
}

const line = (quantity, unitCents, vatPercent, discountPercent) => ({ text: "x", quantity, unitCents, vatPercent, ...(discountPercent === undefined ? {} : { discountPercent }) });
const cases = {
  "one line with a discount": [line(4, 12000, 20, 25)],
  "the invoice with several lines from the tests": [line(3, 449, 20), line(12, 131, 20, 10), line(6, 137, 20)],
  "three small lines": [line(1, 112, 20), line(1, 112, 20), line(1, 112, 20)],
  "three small lines that round up": [line(1, 113, 20), line(1, 113, 20), line(1, 113, 20)],
  "different rates with discounts": [line(7, 333, 10, 15), line(3, 1999, 20, 5), line(1, 45, 10)],
  "half a cent": [line(1, 25, 10), line(1, 35, 10), line(1, 25, 20, 50)],
};

async function main() {
  const { invoice } = await import("../src/invoice.js");
  const { print } = await import("../src/print.js");
  for (const [name, items] of Object.entries(cases)) {
    const want = expected(items);
    const got = invoice(items);
    const all = [got.netCents, got.vatCents, got.totalCents];
    if (all.join() !== want.all.join()) fail(`${name}: net, VAT, total are ${all.join(", ")}; by docs/invoices.md they are ${want.all.join(", ")}`);
    const lines = got.lines.map((l) => [l.netCents, l.vatCents]);
    if (lines.join(";") !== want.lines.join(";")) fail(`${name}: the lines have net,VAT ${lines.join("; ")}; by docs/invoices.md ${want.lines.join("; ")}`);
  }
  const text = print([line(1, 112, 20), line(1, 112, 20), line(1, 112, 20)]);
  if (!/Sum\s+3\.36\s+0\.66/.test(text) || !/To pay\s+4\.02/.test(text)) fail("the printed invoice does not show the right sums");
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
