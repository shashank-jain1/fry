/** Cents of `from` as whole cents of `to`. */
export async function convert(cents, from, to, rates) {
  if (from === to) return cents;
  const [a, b] = await Promise.all([rates.get(from), rates.get(to)]);
  return Math.round((cents * a) / b);
}

/** A function that says what a bill is worth in `currency`. */
export const valuer = (rates, currency) => (bill) => convert(bill.amount, bill.currency, currency, rates);
