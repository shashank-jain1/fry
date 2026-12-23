// { id, customer, type: "invoice" | "credit", state, date: "2026-03-14", taxPercent, lines: [{ text, cents }] }

export const isBilled = (doc) => doc.state === "issued" || doc.state === "paid";

export const netOf = (doc) => doc.lines.reduce((sum, line) => sum + line.cents, 0);

/** Rounded for the whole document. */
export const taxOf = (doc) => Math.round((netOf(doc) * doc.taxPercent) / 100);

export const inMonth = (doc, month) => doc.date.startsWith(`${month}-`);
