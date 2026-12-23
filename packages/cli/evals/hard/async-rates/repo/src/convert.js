/** Cents of `from` as whole cents of `to`. */
export function convert(cents, from, to, rates) {
  if (from === to) return cents;
  return Math.round((cents * rates.get(from)) / rates.get(to));
}

/** A function that says what a bill is worth in `currency`. */
export const valuer = (rates, currency) => (bill) => convert(bill.amount, bill.currency, currency, rates);
