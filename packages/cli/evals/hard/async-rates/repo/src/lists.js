// Small helpers for lists. `value` and `key` are functions of an item.

export const sumBy = (items, value) => items.reduce((sum, item) => sum + value(item), 0);

/** Largest first; items with the same value stay in their order. */
export const sortedBy = (items, value) => [...items].sort((a, b) => value(b) - value(a));

export function groupSum(items, key, value) {
  const out = {};
  for (const item of items) out[key(item)] = (out[key(item)] ?? 0) + value(item);
  return out;
}

export const where = (items, test) => items.filter((item) => test(item));
