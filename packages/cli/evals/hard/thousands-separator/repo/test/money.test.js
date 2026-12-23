import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMoney, parseMoney } from "../src/money.js";
import { toEuro } from "../src/rates.js";

test("formats an amount with two decimals", () => {
  assert.equal(formatMoney(5), "0.05");
  assert.equal(formatMoney(12300), "123.00");
  assert.equal(formatMoney(-950), "-9.50");
});

test("reads an amount", () => {
  assert.equal(parseMoney("123.45"), 12345);
  assert.throws(() => parseMoney("abc"), /Not an amount/);
});

test("euro stay as they are", () => {
  assert.equal(toEuro(1234, "EUR"), 1234);
});

test("dollars become euro", () => {
  const euro = toEuro(10000, "USD");
  assert.ok(euro > 5000 && euro < 15000);
});

test("yen become euro", () => {
  assert.ok(toEuro(1000000, "JPY") < 100000);
});

test("a currency without a rate is an error", () => {
  assert.throws(() => toEuro(100, "XXX"), /No rate for XXX/);
});
