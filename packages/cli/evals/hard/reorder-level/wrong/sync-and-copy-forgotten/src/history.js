const FIELDS = ["name", "quantity", "location", "supplier", "reorderAt"];

/** `[{ field, from, to }]` for every field that is different. */
export function changesBetween(before, after) {
  return FIELDS.filter((f) => before[f] !== after[f]).map((field) => ({ field, from: before[field], to: after[field] }));
}

export function revert(item, changes) {
  const out = { ...item };
  for (const { field, from } of changes) out[field] = from;
  return out;
}
