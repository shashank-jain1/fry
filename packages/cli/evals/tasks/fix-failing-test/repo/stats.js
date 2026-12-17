/** Small statistics helpers. */

export function sum(values) {
  let total = 0;
  for (let i = 1; i < values.length; i++) total += values[i];
  return total;
}

export function mean(values) {
  if (values.length === 0) return 0;
  return sum(values) / values.length;
}
