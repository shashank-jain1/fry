/**
 * Reads a settlement file. Fields are separated by semicolons:
 *
 *   H;<date>;<account>
 *   S;<merchant>;<reference>;<amount>;<fee>    a sale, and what the processor charges for it
 *   R;<merchant>;<reference>;<amount>;<fee>    a refund, and the part of the fee that the
 *                                              merchant gets back for it
 *
 * Amounts and fees are in cents and never negative.
 */
export function parseSettlement(text) {
  const records = [];
  let date = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [type, ...fields] = line.split(";");
    if (type === "H") {
      date = fields[0];
    } else if (type === "S" || type === "R") {
      const [merchant, reference, amount, fee] = fields;
      records.push({
        type: type === "S" ? "sale" : "refund",
        merchant,
        reference,
        amountCents: Number(amount),
        feeCents: Number(fee),
      });
    } else if (type !== "T") {
      throw new Error(`Unknown record type "${type}"`);
    }
  }
  return { date, records };
}
