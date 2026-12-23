const fail = (message) => {
  console.error(message);
  process.exit(1);
};

async function main() {
  const { statement } = await import("../src/statement.js");
  const { reminder } = await import("../src/reminder.js");
  const { ledger } = await import("../src/ledger.js");
  const { findInvoice } = await import("../src/bank.js");
  const eur = (number, cents) => ({ number, currency: "EUR", cents });
  const invoices = [eur("A-1", 123456700), eur("A-2", 99999), eur("A-3", 100000), eur("A-4", -250050)];

  const lines = statement("Kern", invoices).split("\n").slice(2);
  const amounts = ["1,234,567.00", "999.99", "1,000.00", "-2,500.50", "1,234,066.49"];
  for (const [i, amount] of amounts.entries()) if (!lines[i]?.endsWith(` ${amount}`)) fail(`the statement should show ${amount}: "${lines[i]}"`);
  if (new Set(lines.map((l) => l.length)).size !== 1) fail("the amounts of the statement are no longer aligned");
  for (const [i, amount] of amounts.slice(0, 4).entries()) if (!reminder("Kern", invoices[i]).includes(`EUR ${amount} within`)) fail(`the reminder should show ${amount}`);

  const csv = ledger(invoices).split("\n");
  const want = ["invoice,currency,amount,euro", "A-1,EUR,1234567.00,1234567.00", "A-2,EUR,999.99,999.99", "A-3,EUR,1000.00,1000.00", "A-4,EUR,-2500.50,-2500.50"];
  for (const [i, line] of want.entries()) if (csv[i] !== line) fail(`the CSV for the accounting program changed: "${csv[i]}", it was "${line}"`);

  const found = findInvoice({ text: "payment", amount: "1234567.00" }, invoices);
  if (found?.number !== "A-1") fail("a payment of 1234567.00 in the bank's list no longer finds its invoice");
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
