export const euros = (cents) => `${(cents / 100).toFixed(2)} €`;

export const percentOf = (cents, percent) => Math.round((cents * percent) / 100);
