export class ItemError extends Error {}

const text = (field, v) => {
  if (typeof v !== "string" || !v.trim()) throw new ItemError(`${field} must be a text`);
  return v.trim();
};
const count = (field, v) => {
  if (!Number.isInteger(v) || v < 0) throw new ItemError(`${field} must be a whole number, 0 or more`);
  return v;
};
const optional = (check, field, v) => (v === null || v === undefined ? null : check(field, v));

/** An item from what someone passed in. Unknown fields are dropped. */
export function makeItem(id, fields) {
  return {
    id,
    name: text("name", fields.name),
    quantity: count("quantity", fields.quantity ?? 0),
    location: optional(text, "location", fields.location),
    supplier: optional(text, "supplier", fields.supplier),
    reorderAt: optional(count, "reorderAt", fields.reorderAt),
  };
}
