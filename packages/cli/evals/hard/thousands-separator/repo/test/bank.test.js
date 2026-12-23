import assert from "node:assert/strict";
import { test } from "node:test";
import { findInvoice } from "../src/bank.js";
import { formatMoney } from "../src/money.js";
import { toEuro } from "../src/rates.js";

const invoices = [
  { number: "2024-001", currency: "EUR", cents: 9950 },
  { number: "2024-007", currency: "EUR", cents: 1840000 },
  { number: "2024-008", currency: "EUR", cents: 1840000 },
];

test("finds an invoice in dollars", () => {
  const usd = { number: "2024-011", currency: "USD", cents: 5000 };
  assert.equal(findInvoice({ text: "2024-011", amount: formatMoney(toEuro(5000, "USD")) }, [usd]), usd);
});

test("finds the invoice by amount and number", () => {
  assert.equal(findInvoice({ text: "Invoice 2024-008, thanks", amount: "18400.00" }, invoices)?.number, "2024-008");
});

test("the amount is enough when only one invoice has it", () => {
  assert.equal(findInvoice({ text: "payment", amount: "99.50" }, invoices)?.number, "2024-001");
  assert.equal(findInvoice({ text: "payment", amount: "18400.00" }, invoices), undefined);
});
