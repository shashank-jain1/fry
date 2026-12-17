/** Number of days in a month. month is 1-12. */
export function daysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

/** The last day of the month as an ISO date string, e.g. "2024-02-29". */
export function lastDayOfMonth(year, month) {
  const day = daysInMonth(year, month) - 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Whole days from a to b (ISO date strings), counting the end day too: 2024-01-01..2024-01-03 is 3. */
export function daysInclusive(a, b) {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(ms / 86_400_000);
}
