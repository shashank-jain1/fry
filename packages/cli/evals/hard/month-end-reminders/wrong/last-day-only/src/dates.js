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

/** The day one step after `day`. */
export function advance(day, every) {
  const date = parseDay(day);
  if (every === "day") date.setUTCDate(date.getUTCDate() + 1);
  else if (every === "week") date.setUTCDate(date.getUTCDate() + 7);
  else if (every === "month") {
    const day = date.getUTCDate();
    date.setUTCMonth(date.getUTCMonth() + 1);
    if (date.getUTCDate() !== day) date.setUTCDate(0);
  } else if (every === "year") {
    const day = date.getUTCDate();
    date.setUTCFullYear(date.getUTCFullYear() + 1);
    if (date.getUTCDate() !== day) date.setUTCDate(0);
  } else throw new Error(`Unknown interval: ${every}`);
  return formatDay(date);
}
