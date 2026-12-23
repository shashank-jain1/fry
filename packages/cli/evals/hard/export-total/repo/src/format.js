/** 123456 as "1234.56". */
export const euros = (cents) => (cents / 100).toFixed(2);

export const csvCell = (v) => (/[",\n]/.test(v) ? `"${String(v).replaceAll('"', '""')}"` : String(v));
