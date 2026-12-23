/** Theirs if only they changed it, otherwise ours. */
const pick = (field, base, mine, theirs) => (mine[field] === base[field] ? theirs[field] : mine[field]);

/**
 * One item, as it was at the last sync (`base`) and as two devices have it now. A field that only
 * one device changed gets that change, a field that both changed is `mine`. The quantity is
 * special: what both took out or put in counts.
 */
export function sync(base, mine, theirs) {
  return {
    id: base.id,
    name: pick("name", base, mine, theirs),
    quantity: Math.max(0, mine.quantity + theirs.quantity - base.quantity),
    location: pick("location", base, mine, theirs),
    supplier: pick("supplier", base, mine, theirs),
    reorderAt: pick("reorderAt", base, mine, theirs),
  };
}
