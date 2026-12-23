/** The item as people read it. Lines for what is not set are left out. */
export function view(item) {
  return [
    `${item.name} (${item.id})`,
    `Quantity: ${item.quantity}`,
    item.location && `Location: ${item.location}`,
    item.supplier && `Supplier: ${item.supplier}`,
    item.reorderAt !== null && `Reorder at: ${item.reorderAt}`,
  ]
    .filter(Boolean)
    .join("\n");
}
