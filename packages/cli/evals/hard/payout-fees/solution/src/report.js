const money = (cents) => (cents / 100).toFixed(2);

export function report(date, merchants) {
  const lines = [`Settlement of ${date}`, ""];
  lines.push("Merchant".padEnd(20) + ["Sales", "Refunds", "Fees", "Payout"].map((h) => h.padStart(12)).join(""));
  for (const m of merchants) {
    const amounts = [m.salesCents, m.refundsCents, m.feesCents, m.payoutCents];
    lines.push(m.merchant.padEnd(20) + amounts.map((a) => money(a).padStart(12)).join(""));
  }
  return lines.join("\n");
}
