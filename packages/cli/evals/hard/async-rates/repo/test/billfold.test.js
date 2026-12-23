import assert from "node:assert/strict";
import { test } from "node:test";
import { createBus, createRates, createReports, run, watch } from "../src/index.js";

const bills = [
  { id: 1, customer: "Ada", amount: 1000, currency: "USD" },
  { id: 2, customer: "Bo", amount: 700, currency: "EUR" },
  { id: 3, customer: "Ada", amount: 300, currency: "EUR" },
];
const rates = createRates({ EUR: 1, USD: 0.5 });
const reports = createReports({ rates, currency: "EUR" });

test("reports in one currency", () => {
  assert.equal(reports.total(bills), 1500);
  assert.deepEqual(reports.byCustomer(bills), { Ada: 800, Bo: 700 });
  assert.deepEqual(reports.largest(bills, 2).map((b) => b.id), [2, 1]);
  assert.deepEqual(reports.above(bills, 400).map((b) => b.id), [1, 2]);
});

test("a missing rate", () => {
  const odd = [{ id: 9, customer: "Cy", amount: 5, currency: "XXX" }];
  assert.throws(() => reports.total(odd), { code: "no_rate" });
  assert.equal(reports.csv(odd), "id,customer,amount,value\n9,Cy,0.05 XXX,?");
});

test("a letter", () => {
  assert.equal(reports.letter("{{upper customer}}: {{money amount}}", bills[0]), "ADA: 5.00 EUR");
});

test("watching", () => {
  const bus = createBus();
  const told = [];
  watch(bus, { reports, limit: 600, notify: (s) => told.push(s), log: (s) => told.push(`log ${s}`) });
  for (const bill of bills) bus.emit("bill", bill);
  bus.emit("bill", { id: 4, amount: 1, currency: "XXX" });
  assert.deepEqual(told, ["Bill 2 is above 6.00 EUR", "log Bill 4: no rate for XXX"]);
});

test("the command line", () => {
  const out = [];
  const io = { rates, read: () => JSON.stringify(bills), out: (s) => out.push(s), err: (s) => out.push(`err ${s}`) };
  assert.equal(run(["total", "b.json", "EUR"], io), 0);
  assert.equal(run(["total", "b.json", "CHF"], io), 1);
  assert.deepEqual(out, ["15.00 EUR", "err no rate for CHF"]);
});
