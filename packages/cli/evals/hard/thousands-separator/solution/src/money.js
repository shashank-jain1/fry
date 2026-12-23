/** 123456 → "1234.56" */
export function formatMoney(cents) {
  return (cents / 100).toFixed(2);
}

/** For people to read: 123456 → "1,234.56" */
export function displayMoney(cents) {
  return formatMoney(cents).replace(/\B(?=(\d{3})+\.)/g, ",");
}

/** "1234.56" → 123456 */
export function parseMoney(text) {
  const cents = Math.round(Number(text) * 100);
  if (!Number.isFinite(cents)) throw new Error(`Not an amount: ${text}`);
  return cents;
}
