import assert from "node:assert/strict";
import { test } from "node:test";
import { agenda } from "../src/agenda.js";
import { createReminder } from "../src/reminder.js";
import { upcoming } from "../src/upcoming.js";

test("every day and every week", () => {
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2024-02-28", every: "day" }), 3), ["2024-02-28", "2024-02-29", "2024-03-01"]);
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2023-12-27", every: "week" }), 2), ["2023-12-27", "2024-01-03"]);
});

test("every month and every year", () => {
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2023-11-15", every: "month" }), 3), ["2023-11-15", "2023-12-15", "2024-01-15"]);
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2023-05-01", every: "year" }), 2), ["2023-05-01", "2024-05-01"]);
});

test("a month that is too short: the last day", () => {
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2024-01-31", every: "month" }), 2), ["2024-01-31", "2024-02-29"]);
});

test("the agenda puts all reminders in order", () => {
  const list = agenda([createReminder({ title: "bins", start: "2024-01-04", every: "week" }), createReminder({ title: "rent", start: "2024-01-10", every: "month" })], 3);
  assert.deepEqual(
    list.map((e) => `${e.day} ${e.title}`),
    ["2024-01-04 bins", "2024-01-10 rent", "2024-01-11 bins"],
  );
});

test("after a short month it is back on its own day", () => {
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2024-01-31", every: "month" }), 4), ["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30"]);
  assert.deepEqual(upcoming(createReminder({ title: "a", start: "2024-02-29", every: "year" }), 5), ["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29"]);
});
