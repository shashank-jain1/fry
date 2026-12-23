const money = (cents) => (cents / 100).toFixed(2);

export function report(date, merchants) {
  const lines = [`Settlement of ${date}`, ""];
  lines.push("Merchant".padEnd(20) + "Sales".padStart(12) + "Refunds".padStart(12));
  for (const m of merchants) {
    lines.push(m.merchant.padEnd(20) + money(m.salesCents).padStart(12) + money(m.refundsCents).padStart(12));
  }
  return lines.join("\n");
}
