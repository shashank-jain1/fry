import assert from "node:assert/strict";
import { test } from "node:test";
import { invoiceText, payoutOrder, reminderText, subjectOf } from "../src/documents.js";
import { ledger, readLedger, wrongInLedger } from "../src/ledger.js";
import { formatCents, parseCents } from "../src/money.js";
import { render } from "../src/template.js";

const customer = { name: "Ada Lovelace" };
const invoice = { number: "2026-014", date: "2026-03-01", dueDate: "2026-03-15", customer, currency: "EUR", credit: 500, lines: [{ text: "Paper", cents: 1250 }, { text: "Ink", cents: 4999 }] };

test("cents as text and back", () => {
  for (const [cents, text] of [[0, "0.00"], [5, "0.05"], [-5, "-0.05"], [12345, "123.45"], [-99900, "-999.00"]]) {
    assert.equal(formatCents(cents), text);
    assert.equal(parseCents(text), cents);
  }
});

test("templates", () => {
  assert.equal(render('{{"a" | pad:3}}{{x | right:4}}|{{y.z | xml}}', { x: 12, y: { z: "<&>" } }), "a    12|&lt;&amp;&gt;");
  assert.equal(render("{{#l}}\n- {{n}}{{m}}\n{{/l}}\n{{#no}}\nx\n{{/no}}\n", { l: [{ n: 1 }, { n: 2 }], m: "!", no: 0 }), "- 1!\n- 2!\n");
});

test("an invoice", () => {
  const text = invoiceText(invoice);
  assert.match(text, /^Paper {25} {11}12\.50$/m);
  assert.match(text, /We owe you 5\.00 EUR/);
  assert.match(text, /Please pay 57\.49 EUR by 2026-03-15/);
  assert.equal(subjectOf(invoice), "Invoice 2026-014, 57.49 EUR");
});

test("a reminder", () => {
  assert.match(reminderText(customer, [invoice, { ...invoice, number: "2026-015", credit: 0 }]), /- 2026-015, due on 2026-03-15: 62\.49 EUR\n\nThat is 119\.98 EUR in all/);
});

test("a payout order", () => {
  assert.match(payoutOrder("p1", [{ name: "B & C", iban: "DE1", cents: 990, currency: "EUR" }]), /<InstdAmt Ccy="EUR">9\.90<\/InstdAmt><Cdtr><Nm>B &amp; C<\/Nm>/);
});

test("the ledger", () => {
  const text = ledger([invoice]);
  assert.equal(text, "number,date,customer,total,credit,currency\r\n2026-014,2026-03-01,Ada Lovelace,62.49,-5.00,EUR\r\n");
  assert.equal(readLedger(text)[0].credit, -500);
  assert.deepEqual(wrongInLedger(text, [invoice]), []);
  assert.deepEqual(wrongInLedger(text, [{ ...invoice, credit: 0 }]), ["2026-014"]);
});
