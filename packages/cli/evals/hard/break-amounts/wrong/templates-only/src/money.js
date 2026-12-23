/** 123450 cents as "1234.50", -5 as "-0.05". For programs; people get `readableCents`. */
export function formatCents(cents) {
  if (!Number.isSafeInteger(cents)) throw new TypeError(`${cents} is not an amount in cents`);
  const digits = String(Math.abs(cents)).padStart(3, "0");
  return `${cents < 0 ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** 123456750 cents as "1,234,567.50", for people to read. */
export function readableCents(cents) {
  return formatCents(cents).replace(/\d(?=(?:\d{3})+\.)/g, "$&,");
}

/** "1234.50" as 123450 cents. */
export function parseCents(text) {
  const m = /^(-?)(\d+)\.(\d\d)$/.exec(text);
  if (!m) throw new TypeError(`"${text}" is not an amount`);
  const cents = Number(m[2]) * 100 + Number(m[3]);
  return m[1] && cents ? -cents : cents;
}
