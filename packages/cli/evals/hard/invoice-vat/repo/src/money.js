/** Percent of an amount in cents, as a whole number of cents. */
export function percentOf(cents, percent) {
  return Math.round((cents * percent) / 100);
}

export function format(cents) {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}
