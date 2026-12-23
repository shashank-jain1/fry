import { nextRun } from "../src/cron.js";
import { parseSchedule } from "../src/parse.js";
import { Jobs } from "../src/jobs.js";

const MINUTE = 60_000;
const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const iso = (ms) => (typeof ms === "number" ? new Date(ms).toISOString() : String(ms));

/** Wall time as a UTC-like number, from Intl alone. */
const formats = new Map();
function wall(ms, zone) {
  let f = formats.get(zone);
  if (!f) formats.set(zone, (f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })));
  const p = Object.fromEntries(f.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

// zone, the day of the change, and wall times around it
const DAYS = [
  ["Europe/Berlin", "2026-10-25", ["01:30", "02:00", "02:30", "03:00"]],
  ["Europe/Berlin", "2027-03-28", ["01:30", "02:00", "02:30", "03:00"]],
  ["Europe/London", "2026-10-25", ["00:30", "01:15", "02:00"]],
  ["Europe/London", "2027-03-28", ["00:30", "01:15", "02:00"]],
  ["America/New_York", "2026-11-01", ["00:30", "01:00", "01:30", "02:00"]],
  ["America/New_York", "2027-03-14", ["01:30", "02:00", "02:30", "03:00"]],
  ["America/Los_Angeles", "2027-03-14", ["01:59", "02:01", "02:59", "03:00"]],
  ["Pacific/Auckland", "2027-04-04", ["01:45", "02:30", "03:00"]],
  ["Pacific/Auckland", "2026-09-27", ["01:45", "02:30", "03:00"]],
  ["Australia/Lord_Howe", "2027-04-04", ["01:15", "01:45", "02:00"]],
  ["Australia/Lord_Howe", "2026-10-04", ["01:45", "02:10", "02:30"]],
  ["Asia/Kolkata", "2026-10-25", ["02:30"]],
];

for (const [zone, day, times] of DAYS) {
  const noonBefore = Date.parse(`${day}T00:00:00Z`) - 26 * 60 * MINUTE;
  for (const time of times) {
    const [h, m] = time.split(":").map(Number);
    const local = Date.parse(`${day}T${time}:00Z`);
    const first = (l) => {
      for (let t = l - 16 * 60 * MINUTE; t <= l + 16 * 60 * MINUTE; t += MINUTE) if (wall(t, zone) === l) return t;
      return undefined;
    };
    const exists = first(local);
    // Recurring: start after the day before's run.
    const before = first(local - 1440 * MINUTE);
    const wantCron = exists ?? first(local + 1440 * MINUTE);
    const gotCron = nextRun(`${m} ${h} * * *`, before, zone);
    if (gotCron !== wantCron) fail(`"${m} ${h} * * *" in ${zone} around ${day} runs at ${iso(gotCron)}, not ${iso(wantCron)}`);
    const again = nextRun(`${m} ${h} * * *`, gotCron, zone);
    if (exists !== undefined && again !== first(local + 1440 * MINUTE)) fail(`"${m} ${h} * * *" in ${zone} runs again at ${iso(again)} after ${iso(gotCron)}`);
    // One moment.
    let wantOnce = exists;
    if (wantOnce === undefined) {
      // The same distance past the jump: the last minute before it, plus as many minutes as were asked for beyond that.
      let last = local;
      while (first(last) === undefined) last -= MINUTE;
      wantOnce = first(last) + (local - last);
    }
    const once = parseSchedule(`${day} at ${time}`, noonBefore, zone);
    if (once.kind !== "once" || once.at !== wantOnce) fail(`"${day} at ${time}" in ${zone} runs at ${iso(once.at)}, not ${iso(wantOnce)}`);
  }
}

// Chile changes at midnight: 6 September 2026 begins at 01:00.
const santiago = nextRun("0 0 * * *", Date.parse("2026-09-05T12:00:00Z"), "America/Santiago");
if (iso(santiago) !== "2026-09-07T03:00:00.000Z") fail(`midnight in Chile, skipped on 6 September, runs at ${iso(santiago)}`);

// Every quarter of an hour through a night with an hour twice, and one with an hour missing.
for (const [zone, from, to, want] of [
  ["Europe/Berlin", "2026-10-24T23:50:00Z", "2026-10-25T02:20:00Z", ["00:00", "00:15", "00:30", "00:45", "02:00", "02:15"]],
  ["America/New_York", "2026-11-01T04:50:00Z", "2026-11-01T07:20:00Z", ["05:00", "05:15", "05:30", "05:45", "07:00", "07:15"]],
  ["America/New_York", "2027-03-14T06:40:00Z", "2027-03-14T07:20:00Z", ["06:45", "07:00", "07:15"]],
]) {
  const jobs = new Jobs();
  const job = jobs.add("tick", "every 15 minutes", Date.parse(from), zone);
  const got = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += MINUTE) if (jobs.due(t).length) got.push(iso(t).slice(11, 16));
  if (got.join() !== want.join()) fail(`"every 15 minutes" in ${zone} ran at ${got.join(", ")} (UTC), not ${want.join(", ")}`);
  if (!job.nextRun) fail("a recurring job lost its next run");
}
