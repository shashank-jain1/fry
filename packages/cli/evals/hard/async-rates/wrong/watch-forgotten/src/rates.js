export class RateError extends Error {
  constructor(currency) {
    super(`no rate for ${currency}`);
    this.code = "no_rate";
    this.currency = currency;
  }
}

/** Rates from a table: { USD: 0.5 } says that one dollar is worth half a euro. */
export function createRates(table) {
  return {
    async get(currency) {
      if (!Object.hasOwn(table, currency)) throw new RateError(currency);
      return table[currency];
    },
  };
}

/** The same rates, asked only once for each currency. For the time of one report. */
export function remembered(rates) {
  const known = new Map(); // of promises, so that asking twice at the same time is one call too
  return {
    get(currency) {
      if (!known.has(currency)) known.set(currency, rates.get(currency));
      return known.get(currency);
    },
  };
}
