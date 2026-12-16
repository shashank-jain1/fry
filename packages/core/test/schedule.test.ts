import { describe, expect, it } from "vitest";
import { CronError, describeCron, minIntervalMinutes, nextRun, parseCron, systemTimeZone, wallTime, wallToEpoch } from "../src/schedule/cron.js";
import { parseSchedule, ScheduleError } from "../src/schedule/parse.js";

const utc = Date.UTC;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** Wednesday 16 Dec 2026, 10:00 UTC: 15:30 in Kolkata, 05:00 in New York. */
const NOW = utc(2026, 11, 16, 10, 0);
const IST = "Asia/Kolkata";
const NY = "America/New_York";

/** The next `n` runs after `after`. */
function runs(expr: string, after: number, n: number, tz = "UTC"): number[] {
  const out: number[] = [];
  let t = after;
  for (let i = 0; i < n; i++) {
    t = nextRun(expr, t, tz);
    out.push(t);
  }
  return out;
}

describe("parseCron", () => {
  it("parses stars, numbers, lists, ranges and steps", () => {
    const spec = parseCron("*/15 9-17 1,15 * 1-5");
    expect(spec.minute).toEqual([0, 15, 30, 45]);
    expect(spec.hour).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(spec.dom).toEqual([1, 15]);
    expect(spec.month).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(spec.dow).toEqual([1, 2, 3, 4, 5]);
    expect(spec.domAny).toBe(false);
    expect(spec.dowAny).toBe(false);
    expect(spec.source).toBe("*/15 9-17 1,15 * 1-5");
  });

  it("handles stepped ranges, a start with a step, and mixed lists", () => {
    expect(parseCron("10-50/10 * * * *").minute).toEqual([10, 20, 30, 40, 50]);
    expect(parseCron("5/20 * * * *").minute).toEqual([5, 25, 45]);
    expect(parseCron("1,3,5-7,20-30/5 * * * *").minute).toEqual([1, 3, 5, 6, 7, 20, 25, 30]);
    expect(parseCron("0 0 */10 * *").dom).toEqual([1, 11, 21, 31]);
    expect(parseCron("0 0 * */3 *").month).toEqual([1, 4, 7, 10]);
  });

  it("reads month and weekday names in any case, and 7 as Sunday", () => {
    expect(parseCron("0 9 * JAN,jul Mon").month).toEqual([1, 7]);
    expect(parseCron("0 9 * jan-mar *").month).toEqual([1, 2, 3]);
    expect(parseCron("0 9 * * mon-fri").dow).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("0 9 * * SUN").dow).toEqual([0]);
    expect(parseCron("0 9 * * 7").dow).toEqual([0]);
    expect(parseCron("0 9 * * 5-7").dow).toEqual([0, 5, 6]);
    expect(parseCron("0 9 * * 0-7").dow).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(parseCron("0 9 * * */2").dow).toEqual([0, 2, 4, 6]);
  });

  it("flags star day fields and normalises whitespace", () => {
    const spec = parseCron("  0   9 * *   * ");
    expect(spec.domAny).toBe(true);
    expect(spec.dowAny).toBe(true);
    expect(spec.source).toBe("0 9 * * *");
    expect(parseCron("0 0 */2 * 5").domAny).toBe(true);
  });

  it("accepts the @ shorthands", () => {
    expect(parseCron("@daily")).toMatchObject({ minute: [0], hour: [0], source: "@daily" });
    expect(parseCron("@hourly").hour).toHaveLength(24);
    expect(parseCron("@weekly").dow).toEqual([0]);
    expect(parseCron("@yearly")).toMatchObject({ dom: [1], month: [1] });
  });

  it("names the field that is wrong", () => {
    const cases: [string, RegExp][] = [
      ["* * * *", /needs 5 fields .* got 4/],
      ["", /got 0/],
      ["* * * * * *", /got 6/],
      ["60 * * * *", /minute field "60".*out of range \(0-59\)/],
      ["* 24 * * *", /hour field "24"/],
      ["* * 0 * *", /day-of-month field "0"/],
      ["* * 32 * *", /day-of-month field "32"/],
      ["* * * 13 *", /month field "13"/],
      ["* * * * 8", /day-of-week field "8"/],
      ["* * * foo *", /month field "foo".*unknown value "foo"/],
      ["* * * * mon-xyz", /day-of-week field .*unknown value "xyz"/],
      ["* * * * jan", /day-of-week field .*unknown value "jan"/],
      ["5-1 * * * *", /minute field "5-1".*backwards/],
      ["*/0 * * * *", /minute field "\*\/0".*step/],
      ["*/61 * * * *", /step/],
      ["1,,2 * * * *", /empty list item/],
      ["1-2-3 * * * *", /minute field "1-2-3" is not valid/],
      ["? * * * *", /minute field "\?" is not valid/],
    ];
    for (const [expr, message] of cases) {
      expect(() => parseCron(expr), expr).toThrow(CronError);
      expect(() => parseCron(expr), expr).toThrow(message);
    }
  });
});

describe("nextRun", () => {
  it("finds the first matching minute strictly after the given time, with seconds zeroed", () => {
    expect(nextRun("*/15 * * * *", utc(2026, 0, 1, 10, 7, 30), "UTC")).toBe(utc(2026, 0, 1, 10, 15));
    expect(nextRun("*/15 * * * *", utc(2026, 0, 1, 10, 15), "UTC")).toBe(utc(2026, 0, 1, 10, 30));
    expect(nextRun("*/15 * * * *", utc(2026, 0, 1, 10, 14, 59, 999), "UTC")).toBe(utc(2026, 0, 1, 10, 15));
    expect(nextRun("* * * * *", utc(2026, 0, 1, 10, 0, 1), "UTC")).toBe(utc(2026, 0, 1, 10, 1));
    expect(nextRun("*/15 * * * *", NOW + 1234, "UTC") % MIN).toBe(0);
  });

  it("steps through ranges, steps and lists", () => {
    expect(runs("10-50/10 * * * *", utc(2026, 0, 1, 10, 0), 6)).toEqual([
      utc(2026, 0, 1, 10, 10),
      utc(2026, 0, 1, 10, 20),
      utc(2026, 0, 1, 10, 30),
      utc(2026, 0, 1, 10, 40),
      utc(2026, 0, 1, 10, 50),
      utc(2026, 0, 1, 11, 10),
    ]);
    expect(runs("0 9,17 * * *", utc(2026, 0, 1, 12, 0), 3)).toEqual([utc(2026, 0, 1, 17), utc(2026, 0, 2, 9), utc(2026, 0, 2, 17)]);
    expect(nextRun("0 0 1 1 *", utc(2026, 0, 1, 0, 0), "UTC")).toBe(utc(2027, 0, 1));
  });

  it("skips to the next weekday, and reads names", () => {
    // Friday 2 Jan 2026 10:00 -> Monday 5 Jan 09:00.
    expect(nextRun("0 9 * * 1-5", utc(2026, 0, 2, 10, 0), "UTC")).toBe(utc(2026, 0, 5, 9, 0));
    expect(nextRun("0 9 * * mon-fri", utc(2026, 0, 2, 10, 0), "UTC")).toBe(utc(2026, 0, 5, 9, 0));
    // The first Monday of July 2026 is the 6th.
    expect(nextRun("0 9 * jan,jul mon", utc(2026, 1, 1), "UTC")).toBe(utc(2026, 6, 6, 9, 0));
    // 7 is Sunday: Sunday 4 Jan 2026.
    expect(nextRun("0 0 * * 7", utc(2026, 0, 1), "UTC")).toBe(utc(2026, 0, 4));
  });

  it("ORs day-of-month and day-of-week when both are restricted", () => {
    // The 13th or any Friday: Fri 2, Fri 9, Tue 13, Fri 16.
    expect(runs("0 0 13 * 5", utc(2026, 0, 1), 4)).toEqual([utc(2026, 0, 2), utc(2026, 0, 9), utc(2026, 0, 13), utc(2026, 0, 16)]);
  });

  it("ANDs them when either field starts with a star (Vixie)", () => {
    // Odd days that are Fridays: 2 Jan is even, 9 Jan is the first.
    expect(nextRun("0 0 */2 * 5", utc(2026, 0, 1), "UTC")).toBe(utc(2026, 0, 9));
    // A plain star day-of-month: just Fridays.
    expect(nextRun("0 0 * * 5", utc(2026, 0, 1), "UTC")).toBe(utc(2026, 0, 2));
  });

  it("only uses the 31st in months that have one", () => {
    expect(runs("0 0 31 * *", utc(2026, 0, 31, 12), 4)).toEqual([utc(2026, 2, 31), utc(2026, 4, 31), utc(2026, 6, 31), utc(2026, 7, 31)]);
    expect(nextRun("0 0 30 * *", utc(2026, 0, 30, 12), "UTC")).toBe(utc(2026, 2, 30));
  });

  it("finds 29 February in the next leap year", () => {
    expect(nextRun("0 0 29 2 *", utc(2026, 0, 1), "UTC")).toBe(utc(2028, 1, 29));
    expect(nextRun("0 0 29 2 *", utc(2028, 1, 29), "UTC")).toBe(utc(2032, 1, 29));
  });

  it("throws when an expression never runs", () => {
    expect(() => nextRun("0 0 31 2 *", NOW, "UTC")).toThrow(CronError);
    expect(() => nextRun("0 0 30 2 *", NOW, "UTC")).toThrow(/never runs/);
    expect(() => nextRun("0 0 31 4,6,9,11 *", NOW, "UTC")).toThrow(/never runs/);
  });

  it("computes in the wall-clock time of the zone", () => {
    // 15:30 in Kolkata, so 09:00 is tomorrow; 05:00 in New York, so 09:00 is today.
    expect(nextRun("0 9 * * *", NOW, IST)).toBe(utc(2026, 11, 17, 3, 30));
    expect(nextRun("0 9 * * *", NOW, NY)).toBe(utc(2026, 11, 16, 14, 0));
    expect(nextRun("0 9 * * *", NOW, "UTC")).toBe(utc(2026, 11, 17, 9, 0));
    // Monday midnight in Kolkata is Sunday 18:30 UTC.
    expect(nextRun("0 0 * * 1", NOW, IST)).toBe(utc(2026, 11, 20, 18, 30));
    // Half-hour offsets keep "every 15 minutes" on the local quarter hours.
    expect(nextRun("*/15 * * * *", utc(2026, 11, 16, 10, 1), IST)).toBe(utc(2026, 11, 16, 10, 15));
    expect(nextRun("0 * * * *", utc(2026, 11, 16, 10, 1), IST)).toBe(utc(2026, 11, 16, 10, 30));
  });

  it("accepts a parsed spec and defaults to the system zone", () => {
    const spec = parseCron("30 7 * * *");
    expect(nextRun(spec, NOW, IST)).toBe(nextRun("30 7 * * *", NOW, IST));
    expect(nextRun(spec, NOW)).toBe(nextRun(spec, NOW, systemTimeZone()));
  });

  it("rejects an unknown time zone", () => {
    expect(() => nextRun("0 9 * * *", NOW, "Mars/Olympus")).toThrow(/Unknown time zone "Mars\/Olympus"/);
  });

  it("is fast even for a yearly expression", () => {
    const start = performance.now();
    for (let i = 0; i < 20; i++) nextRun("0 0 1 1 *", NOW + i * HOUR, NY);
    expect((performance.now() - start) / 20).toBeLessThan(5);
  });

  describe("daylight saving in New York", () => {
    it("skips a wall time that does not exist (8 Mar 2026, 02:00 -> 03:00)", () => {
      // 7 Mar 07:00 EST: 02:30 on the 8th does not exist, so the next is 9 Mar 02:30 EDT.
      expect(nextRun("30 2 * * *", utc(2026, 2, 7, 12, 0), NY)).toBe(utc(2026, 2, 9, 6, 30));
      // 01:45 EST -> 03:00 EDT, fifteen real minutes later.
      expect(nextRun("*/30 * * * *", utc(2026, 2, 8, 6, 45), NY)).toBe(utc(2026, 2, 8, 7, 0));
      expect(runs("0 * * * *", utc(2026, 2, 8, 5, 30), 3, NY)).toEqual([utc(2026, 2, 8, 6), utc(2026, 2, 8, 7), utc(2026, 2, 8, 8)]);
      // Times after the jump are in EDT.
      expect(nextRun("0 9 * * *", utc(2026, 2, 8, 6, 0), NY)).toBe(utc(2026, 2, 8, 13, 0));
    });

    it("runs a repeated wall time once, the first time (1 Nov 2026, 02:00 -> 01:00)", () => {
      // 01:30 EDT is 05:30 UTC; 01:30 EST (06:30 UTC) is skipped.
      expect(nextRun("30 1 * * *", utc(2026, 9, 31, 12), NY)).toBe(utc(2026, 10, 1, 5, 30));
      expect(nextRun("30 1 * * *", utc(2026, 10, 1, 5, 30), NY)).toBe(utc(2026, 10, 2, 6, 30));
      // Asked from inside the repeated hour: 01:30 already ran.
      expect(nextRun("30 1 * * *", utc(2026, 10, 1, 6, 0), NY)).toBe(utc(2026, 10, 2, 6, 30));
      // Hourly: 01:00 EDT, then 02:00 EST (01:00 EST is the same wall time again).
      expect(runs("0 * * * *", utc(2026, 10, 1, 4, 30), 2, NY)).toEqual([utc(2026, 10, 1, 5), utc(2026, 10, 1, 7)]);
      expect(nextRun("0 2 * * *", utc(2026, 9, 31, 12), NY)).toBe(utc(2026, 10, 1, 7, 0));
    });
  });
});

describe("wall-clock helpers", () => {
  it("reads wall time in a zone", () => {
    expect(wallTime(NOW, IST)).toEqual({ year: 2026, month: 12, day: 16, hour: 15, minute: 30, weekday: 3 });
    expect(wallTime(utc(2026, 11, 16, 0, 0), NY)).toEqual({ year: 2026, month: 12, day: 15, hour: 19, minute: 0, weekday: 2 });
  });

  it("turns wall time into the first matching instant", () => {
    expect(wallToEpoch(2026, 12, 17, 9, 0, IST)).toBe(utc(2026, 11, 17, 3, 30));
    expect(wallToEpoch(2026, 3, 8, 2, 30, NY)).toBeNull();
    expect(wallToEpoch(2026, 3, 8, 2, 30, NY, "later")).toBe(utc(2026, 2, 8, 7, 30));
    expect(wallToEpoch(2026, 11, 1, 1, 30, NY)).toBe(utc(2026, 10, 1, 5, 30));
  });
});

describe("describeCron", () => {
  it("says common expressions in words", () => {
    const cases: [string, string][] = [
      ["* * * * *", "every minute"],
      ["*/15 * * * *", "every 15 minutes"],
      ["0 * * * *", "every hour"],
      ["30 * * * *", "every hour at :30"],
      ["0 */2 * * *", "every 2 hours"],
      ["15 */6 * * *", "every 6 hours at :15"],
      ["30 7 * * *", "every day at 07:30"],
      ["0 0 * * *", "every day at 00:00"],
      ["0 9,17 * * *", "every day at 09:00 and 17:00"],
      ["0 9 * * 1-5", "every weekday at 09:00"],
      ["0 9 * * mon-fri", "every weekday at 09:00"],
      ["0 9 * * 1", "every Monday at 09:00"],
      ["0 17 * * 1,4", "every Monday and Thursday at 17:00"],
      ["15 8 * * 1,3,5", "every Monday, Wednesday and Friday at 08:15"],
      ["0 10 * * 0,6", "every Saturday and Sunday at 10:00"],
      ["0 9 1 * *", "on day 1 of every month at 09:00"],
      ["0 9 1,15 * *", "on days 1 and 15 of every month at 09:00"],
      ["0 0 25 12 *", "every year on 25 December at 00:00"],
      ["0 9 1-31 * 1", "every day at 09:00"],
      ["@daily", "every day at 00:00"],
    ];
    for (const [expr, text] of cases) expect(describeCron(expr), expr).toBe(text);
  });

  it("falls back to the expression for anything unusual", () => {
    for (const expr of ["*/7 * * * *", "0 0 13 * 5", "5,10 4 * * *", "0 0 */2 * 5", "0 1,2,3,4,5 * * *", "0 9 * 1-6 *", "0 9 1 1,7 *"]) {
      expect(describeCron(expr), expr).toBe(`cron ${expr}`);
    }
    expect(describeCron(parseCron("0 9 * * 1-5"))).toBe("every weekday at 09:00");
  });
});

describe("minIntervalMinutes", () => {
  it("finds the smallest gap between runs", () => {
    expect(minIntervalMinutes("* * * * *")).toBe(1);
    expect(minIntervalMinutes("*/15 * * * *")).toBe(15);
    expect(minIntervalMinutes("*/7 * * * *")).toBe(4);
    expect(minIntervalMinutes("0 */2 * * *")).toBe(120);
    expect(minIntervalMinutes("0 9,17 * * *")).toBe(480);
    expect(minIntervalMinutes("0 9 * * *")).toBe(1440);
    expect(minIntervalMinutes("0 9 * * 1")).toBe(1440);
    expect(minIntervalMinutes("58 23 * * *")).toBe(1440);
    expect(minIntervalMinutes("59 0,23 * * *")).toBe(60);
    expect(minIntervalMinutes(parseCron("0,3 * * * *"))).toBe(3);
  });
});

describe("parseSchedule: recurring phrases", () => {
  const cases: [string, string, string?][] = [
    ["every 15 minutes", "*/15 * * * *", "every 15 minutes"],
    ["every minute", "* * * * *", "every minute"],
    ["every 1 minute", "* * * * *"],
    ["every 30 mins", "*/30 * * * *"],
    ["every 60 minutes", "0 * * * *"],
    ["every 2 hours", "0 */2 * * *", "every 2 hours"],
    ["every 1 hour", "0 * * * *"],
    ["hourly", "0 * * * *", "every hour"],
    ["every hour", "0 * * * *", "every hour"],
    ["every day at 7:30", "30 7 * * *", "every day at 07:30"],
    ["daily at 7pm", "0 19 * * *", "every day at 19:00"],
    ["daily", "0 9 * * *", "every day at 09:00"],
    ["every day", "0 9 * * *"],
    ["everyday at 6am", "0 6 * * *"],
    ["every morning", "0 8 * * *", "every day at 08:00"],
    ["every evening", "0 18 * * *", "every day at 18:00"],
    ["every night", "0 21 * * *", "every day at 21:00"],
    ["every morning at 7", "0 7 * * *"],
    ["every day at noon", "0 12 * * *", "every day at 12:00"],
    ["every day at midnight", "0 0 * * *"],
    ["midnight", "0 0 * * *", "every day at 00:00"],
    ["every day at 9am and 5pm", "0 9,17 * * *", "every day at 09:00 and 17:00"],
    ["every weekday at 9am", "0 9 * * 1-5", "every weekday at 09:00"],
    ["weekdays at 9", "0 9 * * 1-5", "every weekday at 09:00"],
    ["every weekday morning", "0 8 * * 1-5"],
    ["on weekdays at 17:45", "45 17 * * 1-5"],
    ["every weekend at 10", "0 10 * * 0,6", "every Saturday and Sunday at 10:00"],
    ["weekends at 11am", "0 11 * * 0,6"],
    ["every monday at 9", "0 9 * * 1", "every Monday at 09:00"],
    ["every mon and thu at 17:00", "0 17 * * 1,4", "every Monday and Thursday at 17:00"],
    ["every monday, wednesday and friday at 8:15am", "15 8 * * 1,3,5", "every Monday, Wednesday and Friday at 08:15"],
    ["every tues & thurs at 6 pm", "0 18 * * 2,4"],
    ["every sunday evening", "0 18 * * 0"],
    ["mondays at 9", "0 9 * * 1"],
    ["on fridays at 4pm", "0 16 * * 5"],
    ["weekly on friday at 5pm", "0 17 * * 5", "every Friday at 17:00"],
    ["weekly", "0 9 * * 1", "every Monday at 09:00"],
    ["every week", "0 9 * * 1"],
    ["weekly at 10", "0 10 * * 1"],
    ["on the 1st at 9am", "0 9 1 * *", "on day 1 of every month at 09:00"],
    ["the 15th of every month at 18:00", "0 18 15 * *"],
    ["on the 1st and 15th", "0 9 1,15 * *", "on days 1 and 15 of every month at 09:00"],
    ["monthly on the 15th", "0 9 15 * *", "on day 15 of every month at 09:00"],
    ["monthly on 3 at 7am", "0 7 3 * *"],
    ["monthly", "0 9 1 * *", "on day 1 of every month at 09:00"],
    ["every month on the 2nd", "0 9 2 * *"],
  ];
  for (const [phrase, cron, text] of cases) {
    it(`reads "${phrase}"`, () => {
      const parsed = parseSchedule(phrase, NOW, IST);
      expect(parsed).toMatchObject({ kind: "cron", cron });
      if (text) expect(parsed.text).toBe(text);
    });
  }

  it("is tolerant of case, extra spaces and trailing punctuation", () => {
    expect(parseSchedule("  Every   Weekday AT 9AM. ", NOW, IST)).toMatchObject({ cron: "0 9 * * 1-5" });
    expect(parseSchedule("Every Day At 7:30!", NOW, IST)).toMatchObject({ cron: "30 7 * * *" });
    expect(parseSchedule("every day at 9 a.m.", NOW, IST)).toMatchObject({ cron: "0 9 * * *" });
    expect(parseSchedule("every day at 9:05pm", NOW, IST)).toMatchObject({ cron: "5 21 * * *" });
    expect(parseSchedule("every day at 21:05", NOW, IST)).toMatchObject({ cron: "5 21 * * *" });
    expect(parseSchedule("every day at 12am", NOW, IST)).toMatchObject({ cron: "0 0 * * *" });
    expect(parseSchedule("every day at 12pm", NOW, IST)).toMatchObject({ cron: "0 12 * * *" });
    expect(parseSchedule("every day at 17", NOW, IST)).toMatchObject({ cron: "0 17 * * *" });
  });

  it("takes a raw cron expression as written", () => {
    expect(parseSchedule("0 9 * * 1-5", NOW, IST)).toEqual({ kind: "cron", cron: "0 9 * * 1-5", text: "every weekday at 09:00" });
    expect(parseSchedule("*/30   9-17 * * mon-fri", NOW, IST)).toEqual({ kind: "cron", cron: "*/30 9-17 * * mon-fri", text: "cron */30 9-17 * * mon-fri" });
    expect(parseSchedule("@hourly", NOW, IST)).toMatchObject({ kind: "cron", cron: "@hourly", text: "every hour" });
  });
});

describe("parseSchedule: one-off phrases", () => {
  // NOW is Wed 16 Dec 2026, 15:30 in Kolkata.
  const cases: [string, number, string?][] = [
    ["in 20 minutes", NOW + 20 * MIN, "once, Wed 16 Dec at 15:50"],
    ["in 1 minute", NOW + MIN],
    ["in 2 hours", NOW + 2 * HOUR, "once, Wed 16 Dec at 17:30"],
    ["in an hour", NOW + HOUR],
    ["in 3 hrs", NOW + 3 * HOUR],
    ["in 1 day", NOW + 24 * HOUR, "once, Thu 17 Dec at 15:30"],
    ["in 2 weeks", NOW + 14 * 24 * HOUR],
    ["tomorrow at 9am", utc(2026, 11, 17, 3, 30), "once, Thu 17 Dec at 09:00"],
    ["tomorrow", utc(2026, 11, 17, 3, 30)],
    ["tomorrow morning", utc(2026, 11, 17, 2, 30)],
    ["tomorrow at noon", utc(2026, 11, 17, 6, 30)],
    ["9pm tomorrow", utc(2026, 11, 17, 15, 30)],
    ["at 18:30", utc(2026, 11, 16, 13, 0), "once, Wed 16 Dec at 18:30"],
    ["today at 18:30", utc(2026, 11, 16, 13, 0)],
    ["at 9", utc(2026, 11, 17, 3, 30), "once, Thu 17 Dec at 09:00"],
    ["at 15:30", utc(2026, 11, 17, 10, 0)],
    ["at 15:31", utc(2026, 11, 16, 10, 1)],
    ["at midnight", utc(2026, 11, 16, 18, 30)],
    ["2026-12-24 10:00", utc(2026, 11, 24, 4, 30), "once, Thu 24 Dec at 10:00"],
    ["on 2026-12-24 at 10am", utc(2026, 11, 24, 4, 30), "once, Thu 24 Dec at 10:00"],
    ["2026-12-24T10:00", utc(2026, 11, 24, 4, 30)],
    ["2027-01-05", utc(2027, 0, 5, 3, 30), "once, Tue 5 Jan 2027 at 09:00"],
  ];
  for (const [phrase, at, text] of cases) {
    it(`reads "${phrase}"`, () => {
      const parsed = parseSchedule(phrase, NOW, IST);
      expect(parsed).toMatchObject({ kind: "once", at });
      if (text) expect(parsed.text).toBe(text);
    });
  }

  it("uses the given zone's calendar", () => {
    expect(parseSchedule("tomorrow at 9am", NOW, "UTC")).toMatchObject({ at: utc(2026, 11, 17, 9, 0) });
    expect(parseSchedule("tomorrow at 9am", NOW, NY)).toMatchObject({ at: utc(2026, 11, 17, 14, 0) });
    // 20:00 UTC is already 01:30 on the 17th in Kolkata, so "tomorrow" is the 18th there.
    const late = utc(2026, 11, 16, 20, 0);
    expect(parseSchedule("tomorrow at 9am", late, IST)).toMatchObject({ at: utc(2026, 11, 18, 3, 30), text: "once, Fri 18 Dec at 09:00" });
    expect(parseSchedule("tomorrow at 9am", late, "UTC")).toMatchObject({ at: utc(2026, 11, 17, 9, 0) });
    expect(parseSchedule("at 18:30", NOW, NY)).toMatchObject({ at: utc(2026, 11, 16, 23, 30) });
  });

  it("moves a one-off time in a spring-forward gap to just after the jump", () => {
    expect(parseSchedule("2027-03-14 02:30", NOW, NY)).toMatchObject({ at: utc(2027, 2, 14, 7, 30) });
  });
});

describe("parseSchedule: refusals", () => {
  const cases: [string, RegExp?][] = [
    ["whenever"],
    [""],
    ["every"],
    ["sometime next week"],
    ["monday at 9"],
    ["every blursday at 9"],
    ["every 7 minutes", /divide the hour evenly/],
    ["every 45 minutes", /divide the hour evenly/],
    ["every 5 hours", /divide the day evenly/],
    ["every 90 minutes", /divide the day evenly/],
    ["every 24 hours", /divide the day evenly/],
    ["every 0 minutes", /at least 1/],
    ["in 0 minutes", /at least 1/],
    ["every day at 25:00", /"25:00" is not a time/],
    ["at 13pm", /"13pm" is not a time/],
    ["every day at 9:60"],
    ["every day at 9am and 5:30pm", /same minute/],
    ["tomorrow at teatime", /"at teatime" is not a time/],
    ["on the 32nd"],
    ["2026-02-30 10:00", /does not exist/],
    ["2025-01-01 10:00", /already passed/],
    ["0 25 * * *", /hour field "25"/],
    ["0 9 * * 1-5 *"],
  ];
  for (const [phrase, message] of cases) {
    it(`refuses "${phrase}"`, () => {
      expect(() => parseSchedule(phrase, NOW, IST)).toThrow(ScheduleError);
      expect(() => parseSchedule(phrase, NOW, IST)).toThrow(/Try: "every weekday at 9am"/);
      if (message) expect(() => parseSchedule(phrase, NOW, IST)).toThrow(message);
    });
  }

  it("quotes the input and gives examples", () => {
    expect(() => parseSchedule("whenever", NOW, IST)).toThrow(
      'Fry could not read "whenever" as a schedule. Try: "every weekday at 9am", "every 2 hours", "tomorrow at 18:00", "in 20 minutes", or a cron expression like "0 9 * * 1-5".',
    );
  });

  it("refuses an unknown time zone as a ScheduleError", () => {
    expect(() => parseSchedule("every day at 9", NOW, "Europe/Nowhere")).toThrow(ScheduleError);
    expect(() => parseSchedule("every day at 9", NOW, "Europe/Nowhere")).toThrow(/Unknown time zone/);
  });
});
