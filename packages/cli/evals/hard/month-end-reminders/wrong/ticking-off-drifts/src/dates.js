const pattern = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseDay(text) {
  const match = pattern.exec(text);
  const date = match && new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (!date || formatDay(date) !== text) throw new Error(`Not a day: ${text}`);
  return date;
}

export function formatDay(date) {
  return date.toISOString().slice(0, 10);
}

/** `months` later, on day `dayOfMonth`, or on the last day when that month is shorter. */
function addMonths(date, months, dayOfMonth) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(dayOfMonth, lastDay)));
}

/** The day one step after `day`, for a reminder that began on `start`. */
export function advance(day, every, start = day) {
  const date = parseDay(day);
  const dayOfMonth = parseDay(start).getUTCDate();
  if (every === "day") date.setUTCDate(date.getUTCDate() + 1);
  else if (every === "week") date.setUTCDate(date.getUTCDate() + 7);
  else if (every === "month") return formatDay(addMonths(date, 1, dayOfMonth));
  else if (every === "year") return formatDay(addMonths(date, 12, dayOfMonth));
  else throw new Error(`Unknown interval: ${every}`);
  return formatDay(date);
}
