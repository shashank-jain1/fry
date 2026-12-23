/** 123456 as "1234.56 EUR". */
export const money = (cents, currency) => `${(cents / 100).toFixed(2)} ${currency}`;
