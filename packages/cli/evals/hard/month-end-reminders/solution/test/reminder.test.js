import assert from "node:assert/strict";
import { test } from "node:test";
import { createReminder, markDone } from "../src/reminder.js";

test("a new reminder is due on its first day", () => {
  const r = createReminder({ title: "Pay the rent", start: "2024-01-15", every: "month" });
  assert.equal(r.next, "2024-01-15");
  assert.equal(r.done, 0);
});

test("ticking it off moves it on", () => {
  const first = createReminder({ title: "Pay the rent", start: "2024-01-15", every: "month" });
  const second = markDone(first);
  assert.equal(second.next, "2024-02-15");
  assert.equal(second.done, 1);
  assert.equal(second.start, "2024-01-15");
  assert.equal(first.next, "2024-01-15");
});

test("refuses a day that does not exist", () => {
  assert.throws(() => createReminder({ title: "x", start: "2024-02-30", every: "month" }), /Not a day/);
});

test("ticking off in a short month keeps the day that was chosen", () => {
  const february = markDone(createReminder({ title: "x", start: "2024-01-31", every: "month" }));
  assert.equal(february.next, "2024-02-29");
  assert.equal(markDone(february).next, "2024-03-31");
});
