import { readFileSync } from "node:fs";

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

async function main() {
  const { parseSettlement } = await import("../src/parse.js");
  const { summarize } = await import("../src/summarize.js");
  const { report } = await import("../src/report.js");

  for (const day of ["2024-03-04", "2024-03-05", "2024-03-06"]) {
    const text = readFileSync(new URL(`./${day}.txt`, import.meta.url), "utf8");
    const [, , , , fees, payout] = text.trim().split("\n").at(-1).split(";").map(Number);
    const all = summarize(parseSettlement(text).records);
    const sum = (key) => all.reduce((n, m) => n + m[key], 0);
    if (sum("payoutCents") !== payout) fail(`${day}: the payouts add up to ${sum("payoutCents")}, the processor transfers ${payout}`);
    if (sum("feesCents") !== fees) fail(`${day}: the fees add up to ${sum("feesCents")}, the processor charges ${fees}`);
  }

  const own = summarize(parseSettlement("H;2024-05-01;X\nS;B;1;10000;320\nR;B;1;4000;40\nR;A;2;2500;25\n").records);
  const want = { A: [0, 2500, 25, -2525], B: [10000, 4000, 360, 5640] };
  for (const [name, values] of Object.entries(want)) {
    const m = own.find((o) => o.merchant === name);
    const got = [m?.salesCents, m?.refundsCents, m?.feesCents, m?.payoutCents];
    if (got.join() !== values.join()) fail(`merchant ${name}: sales, refunds, fees, payout are ${got.join(", ")}, not ${values.join(", ")}`);
  }
  const line = report("2024-05-01", own).split("\n").find((l) => l.startsWith("B ")) ?? "";
  if (!/100\.00\D+40\.00\D+3\.60\D+56\.40/.test(line)) fail(`the report does not show fees and payout after the refunds: "${line}"`);
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
