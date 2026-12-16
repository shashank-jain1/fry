/**
 * Common phrases to a schedule: a five-field cron expression, or one instant for a one-off job.
 * No model is involved, so the result is predictable and testable. See docs/phases/phase-5-assistant.md §7.2.
 */
import { CronError, describeCron, parseCron, wallTime, wallToEpoch } from "./cron.js";

export class ScheduleError extends Error {
  override name = "ScheduleError";
}

export type ParsedSchedule = { kind: "cron"; cron: string; text: string } | { kind: "once"; at: number; text: string };

interface Clock {
  hour: number;
  minute: number;
}

const EXAMPLES = `Try: "every weekday at 9am", "every 2 hours", "tomorrow at 18:00", "in 20 minutes", or a cron expression like "0 9 * * 1-5".`;
const MINUTE_MS = 60_000;
const DEFAULT_TIME: Clock = { hour: 9, minute: 0 };
const DAYPARTS: Record<string, Clock> = {
  morning: { hour: 8, minute: 0 },
  afternoon: { hour: 14, minute: 0 },
  evening: { hour: 18, minute: 0 },
  night: { hour: 21, minute: 0 },
};
const DAYS: Record<string, number> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  wed: 3,
  weds: 3,
  wednesday: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};
const UNITS: Record<string, number> = { minute: 1, min: 1, hour: 60, hr: 60, day: 1440, week: 10080 };
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LIST_SEPARATOR = /\s*(?:,|\band\b|&|\/|\+)\s*/;

function fail(input: string, why?: string): never {
  throw new ScheduleError(`Fry could not read "${input}" as a schedule${why ? ` (${why})` : ""}. ${EXAMPLES}`);
}

export function parseSchedule(input: string, now: number, timeZone: string): ParsedSchedule {
  const raw = input.trim();
  try {
    wallTime(now, timeZone); // validates the zone
    const s = normalize(raw);
    return asCron(raw) ?? asOnce(raw, s, now, timeZone) ?? asRecurring(raw, s) ?? fail(raw);
  } catch (err) {
    if (err instanceof CronError) throw new ScheduleError(`${err.message} ${EXAMPLES}`);
    throw err;
  }
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.!?;,]+$/, "")
    .replace(/\beveryday\b/g, "every day");
}

// ---------------------------------------------------------------------------------------------
// Raw cron

function asCron(raw: string): ParsedSchedule | null {
  const fields = raw.split(/\s+/);
  const looksLikeCron = raw.startsWith("@") || (fields.length === 5 && /^[\d*]/.test(fields[0] ?? "") && fields.every((f) => /^[\w*/,-]+$/.test(f)));
  if (!looksLikeCron) return null;
  const spec = parseCron(raw);
  return { kind: "cron", cron: spec.source, text: describeCron(spec) };
}

// ---------------------------------------------------------------------------------------------
// Times of day

function parseTime(text: string): Clock | null {
  const s = text.trim().replace(/^at /, "");
  if (s === "noon" || s === "midday") return { hour: 12, minute: 0 };
  if (s === "midnight") return { hour: 0, minute: 0 };
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(?:(a|p)\.?m\.?)?$/.exec(s);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  if (minute > 59) return null;
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[3] === "p" ? 12 : 0);
  } else if (hour > 23) return null;
  return { hour, minute };
}

function parseTimes(text: string): Clock[] | null {
  const times = text.split(LIST_SEPARATOR).filter(Boolean).map(parseTime);
  return times.length > 0 && times.every((t) => t !== null) ? (times as Clock[]) : null;
}

// ---------------------------------------------------------------------------------------------
// One-off

function asOnce(raw: string, s: string, now: number, timeZone: string): ParsedSchedule | null {
  const once = (at: number): ParsedSchedule => {
    if (at <= now) fail(raw, "that time has already passed");
    return { kind: "once", at, text: `once, ${formatOnce(at, now, timeZone)}` };
  };
  const today = wallTime(now, timeZone);
  const onDay = (offset: number, t: Clock): number => {
    const d = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    return wallToEpoch(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), t.hour, t.minute, timeZone, "later") as number;
  };

  let m = /^in (\d+|an?|one) (minute|min|hour|hr|day|week)s?$/.exec(s);
  if (m) {
    const n = /^\d+$/.test(m[1] as string) ? Number(m[1]) : 1;
    if (n < 1) fail(raw, "the delay must be at least 1");
    return once(now + n * (UNITS[m[2] as string] as number) * MINUTE_MS);
  }

  m = /^tomorrow(?: (.+))?$/.exec(s) ?? /^(?:at )?(.+) tomorrow$/.exec(s);
  if (m) {
    const t = m[1] === undefined ? DEFAULT_TIME : (DAYPARTS[m[1]] ?? parseTime(m[1]));
    if (!t) fail(raw, `"${m[1]}" is not a time Fry understands`);
    return once(onDay(1, t));
  }

  m = /^(?:today )?at (.+)$/.exec(s);
  if (m) {
    const t = parseTime(m[1] as string);
    if (!t) return null;
    const at = onDay(0, t);
    return once(at > now ? at : onDay(1, t));
  }

  m = /^(?:on )?(\d{4})-(\d{1,2})-(\d{1,2})(?:(?: at | |t)(.+))?$/.exec(s);
  if (m) {
    const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const check = new Date(Date.UTC(year, month - 1, day));
    if (month < 1 || month > 12 || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) fail(raw, "that date does not exist");
    const t = m[4] === undefined ? DEFAULT_TIME : parseTime(m[4]);
    if (!t) fail(raw, `"${m[4]}" is not a time Fry understands`);
    return once(wallToEpoch(year, month, day, t.hour, t.minute, timeZone, "later") as number);
  }
  return null;
}

function formatOnce(at: number, now: number, timeZone: string): string {
  const w = wallTime(at, timeZone);
  const year = w.year === wallTime(now, timeZone).year ? "" : ` ${w.year}`;
  return `${SHORT_DAYS[w.weekday]} ${w.day} ${SHORT_MONTHS[w.month - 1]}${year} at ${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------------------------
// Recurring

function asRecurring(raw: string, s: string): ParsedSchedule | null {
  let rest = s;
  const every = /^(?:every|each) /.test(rest);
  if (every) rest = rest.replace(/^(?:every|each) /, "");

  if (rest === "hourly") return cron("0 * * * *");
  const interval = /^(?:(\d+|an?|one) )?(minute|min|hour|hr)s?$/.exec(rest);
  if (interval) {
    if (!every) return null;
    const n = interval[1] === undefined || !/^\d+$/.test(interval[1]) ? 1 : Number(interval[1]);
    const minutes = n * (UNITS[interval[2] as string] as number);
    if (minutes < 1) fail(raw, "the interval must be at least 1");
    if (minutes < 60) {
      if (60 % minutes !== 0) fail(raw, "a minute interval must divide the hour evenly: 1, 2, 3, 4, 5, 6, 10, 12, 15, 20 or 30");
      return cron(minutes === 1 ? "* * * * *" : `*/${minutes} * * * *`);
    }
    const hours = minutes / 60;
    if (!Number.isInteger(hours) || 24 % hours !== 0 || hours === 24) fail(raw, "an hour interval must divide the day evenly: 1, 2, 3, 4, 6, 8 or 12");
    return cron(hours === 1 ? "0 * * * *" : `0 */${hours} * * *`);
  }

  // Split off "at <time>", then a trailing "morning"/"evening"/... or a bare "noon"/"midnight".
  let head = rest;
  let times: Clock[] | null = null;
  const at = /^(.*?) ?\bat (.+)$/.exec(rest);
  if (at) {
    head = at[1] as string;
    times = parseTimes(at[2] as string);
    if (!times) fail(raw, `"${at[2]}" is not a time Fry understands`);
  }
  let dayWord = false;
  const part = /^(?:(.*) )?(morning|afternoon|evening|night)$/.exec(head);
  if (part) {
    head = part[1] ?? "";
    times ??= [DAYPARTS[part[2] as string] as Clock];
    dayWord = true;
  } else if (head === "noon" || head === "midnight") {
    times ??= [parseTime(head) as Clock];
    head = "";
    dayWord = true;
  }
  head = head.replace(/^on /, "");

  let dom = "*";
  let dow = "*";
  let m: RegExpExecArray | null;
  if (head === "daily" || ((head === "day" || head === "days") && every) || (head === "" && dayWord)) {
    // every day
  } else if (head === "weekdays" || (head === "weekday" && every)) dow = "1-5";
  else if (head === "weekends" || (head === "weekend" && every)) dow = "0,6";
  else if ((m = /^weekly(?: on (.+))?$/.exec(head)) || (every && (m = /^week(?: on (.+))?$/.exec(head)))) {
    dow = m[1] === undefined ? "1" : (days(m[1], true) ?? fail(raw, `"${m[1]}" is not a day of the week`));
  } else if ((m = /^monthly(?: on (.+))?$/.exec(head)) || (every && (m = /^month(?: on (.+))?$/.exec(head)))) {
    dom = m[1] === undefined ? "1" : (monthDays(m[1], false) ?? fail(raw, `"${m[1]}" is not a day of the month`));
  } else if ((m = /^the (.+?)(?: of (?:every|each|the) month)?$/.exec(head))) {
    dom = monthDays(m[1] as string, true) ?? fail(raw, `"${m[1]}" is not a day of the month`);
  } else {
    const list = days(head, every);
    if (list === null) return null;
    dow = list;
  }

  const clock = times ?? [DEFAULT_TIME];
  const minutes = new Set(clock.map((t) => t.minute));
  if (minutes.size > 1) fail(raw, "several times in one schedule must share the same minute");
  const hours = [...new Set(clock.map((t) => t.hour))].sort((a, b) => a - b);
  return cron(`${clock[0]?.minute ?? 0} ${hours.join(",")} ${dom} * ${dow}`);
}

/** "monday", "mon and thu", "mondays, wednesdays and fridays" to a cron day-of-week list. Singular names need "every". */
function days(text: string, every: boolean): string | null {
  const items = text.split(LIST_SEPARATOR).filter(Boolean);
  if (items.length === 0) return null;
  const found = new Set<number>();
  let plural = false;
  for (const item of items) {
    let d = DAYS[item];
    if (d === undefined && item.endsWith("s")) {
      d = DAYS[item.slice(0, -1)];
      if (d !== undefined) plural = true;
    }
    if (d === undefined) return null;
    found.add(d);
  }
  if (!every && !plural) return null;
  const list = [...found].sort((a, b) => a - b);
  return list.join(",") === "1,2,3,4,5" ? "1-5" : list.join(",");
}

/** "1st", "15th", "1st and 15th" (or bare numbers unless `needSuffix`) to a cron day-of-month list. */
function monthDays(text: string, needSuffix: boolean): string | null {
  const found = new Set<number>();
  for (const item of text.replace(/^the /, "").split(LIST_SEPARATOR).filter(Boolean)) {
    const m = /^(?:the )?(\d{1,2})(st|nd|rd|th)?$/.exec(item);
    if (!m || (needSuffix && !m[2])) return null;
    const n = Number(m[1]);
    if (n < 1 || n > 31) return null;
    found.add(n);
  }
  return found.size === 0 ? null : [...found].sort((a, b) => a - b).join(",");
}

function cron(expr: string): ParsedSchedule {
  const spec = parseCron(expr);
  return { kind: "cron", cron: spec.source, text: describeCron(spec) };
}
