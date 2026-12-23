// Bookkeeping: turns the monthly customer export into ledger entries, on stdout.
// usage: ledger-load.js <export.csv>
import { readFileSync } from "node:fs";

function cells(line) {
  const out = [];
  for (const m of line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)) out.push(m[1] === undefined ? m[2] : m[1].replaceAll('""', '"'));
  return out;
}

const [head, ...lines] = readFileSync(process.argv[2], "utf8").trimEnd().split("\n").map(cells);
const at = (name) => {
  const i = head.indexOf(name);
  if (i < 0) {
    console.error(`the export has no column "${name}" yet`);
    process.exit(1);
  }
  return i;
};
const customer = at("customer");
const total = at("total_cents");

for (const line of lines) {
  // The ledger counts in whole cents. It has no minus sign: what we owe a customer goes to the other side.
  if (!/^-?\d+$/.test(line[total])) {
    console.error(`"${line[total]}" of ${line[customer]} is not a number of cents`);
    process.exit(1);
  }
  const cents = Number(line[total]);
  console.log(`${cents < 0 ? "CREDIT" : "DEBIT"} 1400 ${Math.abs(cents)} ${line[customer]}`);
}
