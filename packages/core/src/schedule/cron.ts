/**
 * Fry's own five-field cron evaluator: `minute hour day-of-month month day-of-week`.
 *
 * Supports `*`, numbers, lists, ranges, steps, month and weekday names, day-of-week 7 as Sunday,
 * the `@hourly`-style shorthands, and the Vixie rule that day-of-month and day-of-week are OR-ed when
 * both are restricted. Next runs are computed in the wall-clock time of an IANA time zone: a wall time
 * that does not exist (spring forward) is skipped, and one that happens twice (fall back) runs once.
 */

export class CronError extends Error {
  override name = "CronError";
}

export interface CronSpec {
  minute: number[];
  hour: number[];
  dom: number[];
  month: number[];
  dow: number[];
  /** The day-of-month field starts with `*` (Vixie's DOM_STAR). */
  domAny: boolean;
  /** The day-of-week field starts with `*` (Vixie's DOW_STAR). */
  dowAny: boolean;
  source: string;
}

/** Wall-clock parts of an instant in some time zone. `weekday` is 0 (Sunday) to 6. */
export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** How far ahead nextRun looks before deciding an expression never fires. */
const SEARCH_DAYS = 366 * 5 + 2;

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DOW_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const DAY_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_LABELS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
  namesFrom?: number;
}

const FIELDS: Field[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day-of-month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, namesFrom: 1 },
  { name: "day-of-week", min: 0, max: 7, names: DOW_NAMES, namesFrom: 0 },
];

const SHORTHANDS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

export function parseCron(expr: string): CronSpec {
  const source = expr.trim().replace(/\s+/g, " ");
  const expanded = SHORTHANDS[source.toLowerCase()] ?? source;
  const parts = expanded === "" ? [] : expanded.split(" ");
  if (parts.length !== 5) {
    throw new CronError(`Cron "${source}" needs 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}.`);
  }
  const lists = parts.map((text, i) => parseField(text, FIELDS[i] as Field, source));
  return {
    minute: lists[0] as number[],
    hour: lists[1] as number[],
    dom: lists[2] as number[],
    month: lists[3] as number[],
    dow: lists[4] as number[],
    domAny: (parts[2] as string).startsWith("*"),
    dowAny: (parts[4] as string).startsWith("*"),
    source,
  };
}

function parseField(text: string, field: Field, source: string): number[] {
  const bad = (why: string): never => {
    throw new CronError(`Cron "${source}": the ${field.name} field "${text}" ${why}.`);
  };
  const isDow = field.name === "day-of-week";
  const values = new Set<number>();
  for (const part of text.split(",")) {
    if (part === "") bad("has an empty list item");
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i.exec(part);
    if (!m) bad(`is not valid (expected *, a number, a list, a range or a step like */15)`);
    const [, base = "", stepText] = m as RegExpExecArray;
    let lo: number;
    let hi: number;
    if (base === "*") {
      lo = field.min;
      hi = isDow ? 6 : field.max;
    } else {
      const [a = "", b] = base.split("-");
      lo = value(a, field, bad);
      hi = b !== undefined ? value(b, field, bad) : stepText !== undefined ? field.max : lo;
      if (lo > hi) bad(`has a range that runs backwards (${a}-${b})`);
    }
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1 || step > field.max - field.min + 1) bad(`has a step of ${stepText}, which is out of range`);
    for (let v = lo; v <= hi; v += step) values.add(isDow && v === 7 ? 0 : v);
  }
  return [...values].sort((x, y) => x - y);
}

function value(token: string, field: Field, bad: (why: string) => never): number {
  let n: number;
  if (/^\d+$/.test(token)) n = Number(token);
  else {
    const i = field.names?.indexOf(token.toLowerCase()) ?? -1;
    if (i < 0) return bad(`has an unknown value "${token}"`);
    n = i + (field.namesFrom ?? 0);
  }
  if (n < field.min || n > field.max) bad(`has ${token}, which is out of range (${field.min}-${field.max})`);
  return n;
}

// ---------------------------------------------------------------------------------------------
// Time zones

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      });
    } catch {
      throw new CronError(`Unknown time zone "${timeZone}".`);
    }
    formatters.set(timeZone, f);
  }
  return f;
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** The wall-clock date and time of `epoch` (ms) in `timeZone`. */
export function wallTime(epoch: number, timeZone: string): WallTime {
  const out: WallTime = { year: 0, month: 0, day: 0, hour: 0, minute: 0, weekday: 0 };
  for (const p of formatter(timeZone).formatToParts(epoch)) {
    if (p.type === "weekday") out.weekday = WEEKDAYS[p.value] ?? 0;
    else if (p.type === "year" || p.type === "month" || p.type === "day" || p.type === "hour" || p.type === "minute") out[p.type] = Number(p.value);
  }
  if (out.hour === 24) out.hour = 0;
  return out;
}

/** The zone's UTC offset in ms at `epoch`, to the minute. */
function offsetAt(epoch: number, timeZone: string): number {
  const w = wallTime(epoch, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - Math.floor(epoch / MINUTE_MS) * MINUTE_MS;
}

/**
 * The first instant (epoch ms) at which the wall clock in `timeZone` reads the given date and time.
 * A wall time that falls in a spring-forward gap gives `null` with `gap: "skip"`, or the instant the
 * same distance past the jump with `gap: "later"` (02:30 becomes 03:30).
 */
export function wallToEpoch(year: number, month: number, day: number, hour: number, minute: number, timeZone: string, gap: "skip" | "later" = "skip"): number | null {
  const local = Date.UTC(year, month - 1, day, hour, minute);
  const before = offsetAt(local - DAY_MS, timeZone);
  const after = offsetAt(local + DAY_MS, timeZone);
  if (before === after) return local - before;
  let best: number | null = null;
  for (const offset of [before, after]) {
    const candidate = local - offset;
    if (offsetAt(candidate, timeZone) === offset && (best === null || candidate < best)) best = candidate;
  }
  if (best === null && gap === "later") return local - before;
  return best;
}

// ---------------------------------------------------------------------------------------------
// Evaluation

function toSpec(expr: string | CronSpec): CronSpec {
  return typeof expr === "string" ? parseCron(expr) : expr;
}

/** The first matching minute strictly after `after` (epoch ms), in the wall-clock time of `timeZone`. */
export function nextRun(expr: string | CronSpec, after: number, timeZone: string = systemTimeZone()): number {
  const spec = toSpec(expr);
  const months = new Set(spec.month);
  const doms = new Set(spec.dom);
  const dows = new Set(spec.dow);
  const either = !spec.domAny && !spec.dowAny;
  const start = wallTime(after, timeZone);
  const startKey = start.hour * 60 + start.minute;
  let dayMs = Date.UTC(start.year, start.month - 1, start.day);
  for (let i = 0; i <= SEARCH_DAYS; i++, dayMs += DAY_MS) {
    const date = new Date(dayMs);
    const month = date.getUTCMonth() + 1;
    if (!months.has(month)) continue;
    const day = date.getUTCDate();
    const domHit = doms.has(day);
    const dowHit = dows.has(date.getUTCDay());
    if (either ? !(domHit || dowHit) : !(domHit && dowHit)) continue;
    const year = date.getUTCFullYear();
    for (const hour of spec.hour) {
      if (i === 0 && hour < start.hour) continue;
      for (const minute of spec.minute) {
        // Wall times at or before `after`'s own wall time have first instants at or before `after`.
        if (i === 0 && hour * 60 + minute <= startKey) continue;
        const at = wallToEpoch(year, month, day, hour, minute, timeZone);
        if (at !== null && at > after) return at;
      }
    }
  }
  throw new CronError(`Cron "${spec.source}" never runs (no matching time within 5 years).`);
}

// ---------------------------------------------------------------------------------------------
// Description

const pad2 = (n: number): string => String(n).padStart(2, "0");

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The step `n` if `list` is exactly 0, n, 2n, ... covering `size` values and `n` divides `size`. */
function evenStep(list: number[], size: number): number | null {
  if (list.length < 2) return null;
  const n = (list[1] as number) - (list[0] as number);
  if (list[0] !== 0 || size % n !== 0 || list.length !== size / n) return null;
  return list.every((v, i) => v === i * n) ? n : null;
}

export function describeCron(expr: string | CronSpec): string {
  const spec = toSpec(expr);
  const fallback = `cron ${spec.source}`;
  const { minute, hour, dom, month, dow } = spec;
  const allMonths = month.length === 12;
  let domRestricted = dom.length !== 31;
  let dowRestricted = dow.length !== 7;
  if (!spec.domAny && !spec.dowAny && (!domRestricted || !dowRestricted)) {
    // OR-ed with a full field: every day.
    domRestricted = false;
    dowRestricted = false;
  }
  if (domRestricted && dowRestricted) return fallback;
  const oneMinute = minute.length === 1 ? (minute[0] as number) : null;

  if (!domRestricted && !dowRestricted && allMonths) {
    if (hour.length === 24) {
      const n = evenStep(minute, 60);
      if (n !== null) return n === 1 ? "every minute" : `every ${n} minutes`;
      if (oneMinute !== null) return oneMinute === 0 ? "every hour" : `every hour at :${pad2(oneMinute)}`;
      return fallback;
    }
    if (oneMinute === null) return fallback;
    const n = evenStep(hour, 24);
    if (n !== null && n > 1) return oneMinute === 0 ? `every ${n} hours` : `every ${n} hours at :${pad2(oneMinute)}`;
  }

  if (oneMinute === null || hour.length > 4) return fallback;
  const at = `at ${joinAnd(hour.map((h) => `${pad2(h)}:${pad2(oneMinute)}`))}`;
  if (allMonths) {
    if (!domRestricted && !dowRestricted) return `every day ${at}`;
    if (dowRestricted) {
      if (dow.join(",") === "1,2,3,4,5") return `every weekday ${at}`;
      const names = [...dow].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => DAY_LABELS[d] as string);
      return `every ${joinAnd(names)} ${at}`;
    }
    return `on day${dom.length > 1 ? "s" : ""} ${joinAnd(dom.map(String))} of every month ${at}`;
  }
  if (month.length === 1 && dom.length === 1 && domRestricted) return `every year on ${dom[0]} ${MONTH_LABELS[(month[0] as number) - 1]} ${at}`;
  return fallback;
}

/**
 * The smallest gap in minutes between consecutive runs, from the times of day the expression fires
 * at (day restrictions are ignored, so this can only under-estimate). One run a day gives 1440.
 */
export function minIntervalMinutes(expr: string | CronSpec): number {
  const spec = toSpec(expr);
  const times: number[] = [];
  for (const h of spec.hour) for (const m of spec.minute) times.push(h * 60 + m);
  if (times.length <= 1) return 1440;
  let min = (times[0] as number) + 1440 - (times[times.length - 1] as number);
  for (let i = 1; i < times.length; i++) min = Math.min(min, (times[i] as number) - (times[i - 1] as number));
  return min;
}
