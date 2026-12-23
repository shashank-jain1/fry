import assert from "node:assert/strict";
import { test } from "node:test";
import { CronError, describeCron, nextRun, wallTime } from "../src/cron.js";
import { Jobs } from "../src/jobs.js";
import { parseSchedule } from "../src/parse.js";

const at = (iso) => Date.parse(iso);
const iso = (ms) => new Date(ms).toISOString();

test("next runs in UTC", () => {
  assert.equal(iso(nextRun("0 9 * * 1-5", at("2026-06-05T09:00:00Z"), "UTC")), "2026-06-08T09:00:00.000Z");
  assert.equal(iso(nextRun("*/15 * * * *", at("2026-06-05T09:07:00Z"), "UTC")), "2026-06-05T09:15:00.000Z");
  assert.equal(iso(nextRun("0 0 29 2 *", at("2026-06-05T09:07:00Z"), "UTC")), "2028-02-29T00:00:00.000Z");
});

test("day of month and day of week are OR-ed when both are given", () => {
  assert.equal(iso(nextRun("0 0 13 * 5", at("2026-06-06T00:00:00Z"), "UTC")), "2026-06-12T00:00:00.000Z");
  assert.equal(iso(nextRun("0 0 13 * 5", at("2026-06-12T00:00:00Z"), "UTC")), "2026-06-13T00:00:00.000Z");
});

test("wall-clock time in a zone, summer and winter", () => {
  assert.equal(iso(nextRun("30 2 * * *", at("2026-07-01T12:00:00Z"), "Europe/Berlin")), "2026-07-02T00:30:00.000Z");
  assert.equal(iso(nextRun("30 2 * * *", at("2026-12-01T12:00:00Z"), "Europe/Berlin")), "2026-12-02T01:30:00.000Z");
  assert.equal(wallTime(at("2026-12-02T01:30:00Z"), "America/New_York").hour, 20);
});

test("a run at a time the clocks skip is left out", () => {
  assert.equal(iso(nextRun("30 2 * * *", at("2027-03-27T12:00:00Z"), "Europe/Berlin")), "2027-03-29T00:30:00.000Z");
});

test("phrases", () => {
  const now = at("2026-06-05T10:00:00Z");
  assert.deepEqual(parseSchedule("every weekday at 9am", now, "UTC"), { kind: "cron", cron: "0 9 * * 1-5", text: "every weekday at 09:00" });
  assert.deepEqual(parseSchedule("tomorrow at 18:00", now, "UTC"), { kind: "once", at: at("2026-06-06T18:00:00Z"), text: "once, Sat 6 Jun at 18:00" });
  assert.equal(describeCron("*/15 * * * *"), "every 15 minutes");
  assert.throws(() => nextRun("0 0 31 2 *", now, "UTC"), CronError);
});

test("due jobs move on", () => {
  const jobs = new Jobs();
  const now = at("2026-06-05T10:00:00Z");
  jobs.add("tidy", "every hour", now, "UTC");
  const once = jobs.add("call", "in 90 minutes", now, "UTC");
  assert.deepEqual(jobs.due(at("2026-06-05T11:00:00Z")), ["tidy"]);
  assert.deepEqual(jobs.due(at("2026-06-05T11:30:00Z")), ["call"]);
  assert.equal(once.nextRun, undefined);
});
