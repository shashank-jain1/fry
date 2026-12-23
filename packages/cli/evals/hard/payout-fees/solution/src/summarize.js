/** One entry for each merchant, sorted by name. */
export function summarize(records) {
  const merchants = new Map();
  for (const record of records) {
    let entry = merchants.get(record.merchant);
    if (!entry) {
      entry = { merchant: record.merchant, salesCents: 0, refundsCents: 0, feesCents: 0, payoutCents: 0 };
      merchants.set(record.merchant, entry);
    }
    if (record.type === "sale") {
      entry.salesCents += record.amountCents;
      entry.feesCents += record.feeCents;
    } else {
      entry.refundsCents += record.amountCents;
      entry.feesCents += record.feeCents;
    }
    entry.payoutCents = entry.salesCents - entry.refundsCents - entry.feesCents;
  }
  return [...merchants.values()].sort((a, b) => (a.merchant < b.merchant ? -1 : 1));
}
