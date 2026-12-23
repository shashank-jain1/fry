/** 123456 → "1234.56" */
export function formatMoney(cents) {
  return (cents / 100).toFixed(2);
}

/** "1234.56" → 123456 */
export function parseMoney(text) {
  const cents = Math.round(Number(text) * 100);
  if (!Number.isFinite(cents)) throw new Error(`Not an amount: ${text}`);
  return cents;
}
