// Small helpers for lists. `key` is a function of an item, `value` and `test` are async ones.

export const sumBy = async (items, value) => (await Promise.all(items.map(value))).reduce((sum, v) => sum + v, 0);

/** Largest first; items with the same value stay in their order. */
export async function sortedBy(items, value) {
  const values = await Promise.all(items.map(value));
  return items.map((item, i) => ({ item, value: values[i] })).sort((a, b) => b.value - a.value).map((x) => x.item);
}

export async function groupSum(items, key, value) {
  const values = await Promise.all(items.map(value));
  const out = {};
  items.forEach((item, i) => {
    out[key(item)] = (out[key(item)] ?? 0) + values[i];
  });
  return out;
}

export async function where(items, test) {
  const keep = await Promise.all(items.map(test));
  return items.filter((_, i) => keep[i]);
}
