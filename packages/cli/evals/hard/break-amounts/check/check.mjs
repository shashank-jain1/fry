import { invoiceText, payoutOrder, reminderText, subjectOf } from "../src/documents.js";
import { ledger, readLedger, wrongInLedger } from "../src/ledger.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const is = (what, got, want) => {
  if (got !== want) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const has = (what, text, want) => {
  if (!text.includes(want)) fail(`${what} does not have ${JSON.stringify(want)}: ${JSON.stringify(text)}`);
};

const customer = { name: "Ada Lovelace" };
const make = (number, cents, credit = 0) => ({ number, date: "2026-03-01", dueDate: "2026-03-15", customer, currency: "EUR", credit, lines: cents.map((c, i) => ({ text: `Item ${i + 1}`, cents: c })) });
const big = make("2026-014", [123456750, 100000, 99999, -250000, 5], 1234567);
// 1,234,567.50 + 1,000.00 + 999.99 - 2,500.00 + 0.05 = 1,234,067.54; less 12,345.67 = 1,221,721.87

// What a customer reads.
const text = invoiceText(big);
const [before, rest] = text.split("[code]\n");
const code = rest?.split("[/code]")[0].split("\n");
if (!code) fail("the invoice has no payment code any more");
["1,234,567.50", "1,000.00", "999.99", "-2,500.00", "0.05"].forEach((amount, i) => has("the invoice", before, `${`Item ${i + 1}`.padEnd(30)}${amount.padStart(16)}\n`));
has("the invoice", before, `${"Total".padEnd(30)}${"1,234,067.54".padStart(16)} EUR\n`);
has("the invoice", before, "We owe you 12,345.67 EUR");
has("the invoice", before, "Please pay 1,221,721.87 EUR by");
is("the subject of an invoice", subjectOf(big), "Invoice 2026-014, 1,221,721.87 EUR");
is("the subject of a reminder", subjectOf(big, { reminder: true }), "Reminder: invoice 2026-014, 1,221,721.87 EUR");
const reminder = reminderText(customer, [big, make("2026-015", [99999]), make("2026-016", [100000])]);
for (const line of ["2026-014, due on 2026-03-15: 1,221,721.87 EUR\n", "2026-015, due on 2026-03-15: 999.99 EUR\n", "2026-016, due on 2026-03-15: 1,000.00 EUR\n", "That is 1,223,721.86 EUR in all"]) has("the reminder", reminder, line);

// What a program reads.
is("line 8 of the payment code", code[7], "EUR1221721.87");
is("the lines of the payment code", code.join("|"), "BCD|002|1|SCT|BYLADEM1001|Example Shop GmbH|DE02120300000000202051|EUR1221721.87|||2026-014|");
is("line 8 of the payment code for exactly a thousand", invoiceText(make("1", [100000])).split("[code]\n")[1].split("\n")[7], "EUR1000.00");
const order = payoutOrder("p1", [{ name: "B & C", iban: "DE1", cents: 123456750, currency: "EUR" }, { name: "D", iban: "DE2", cents: 100000, currency: "EUR" }]);
has("the payout order", order, "<CtrlSum>1235567.50</CtrlSum>");
has("the payout order", order, '<InstdAmt Ccy="EUR">1234567.50</InstdAmt>');
has("the payout order", order, '<InstdAmt Ccy="EUR">1000.00</InstdAmt>');
is("the ledger", ledger([big]), "number,date,customer,total,credit,currency\r\n2026-014,2026-03-01,Ada Lovelace,1234067.54,-12345.67,EUR\r\n");
is("the total read back from the ledger", readLedger(ledger([big]))[0].total, 123406754);
is("what is wrong in our own ledger", wrongInLedger(ledger([big]), [big]).join(), "");
