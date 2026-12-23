import { createStore } from "./store.js";

const toRecord = (item) => ({
  id: item.id,
  name: item.name,
  quantity: item.quantity,
  ...(item.location && { location: item.location }),
  ...(item.supplier && { supplier: item.supplier }),
  ...(item.reorderAt !== null && { reorderAt: item.reorderAt }),
});

const fromRecord = (r) => ({
  id: r.id,
  name: r.name,
  quantity: r.quantity,
  location: r.location ?? null,
  supplier: r.supplier ?? null,
  reorderAt: r.reorderAt ?? null,
});

export function serialize(store) {
  const items = store.list();
  const history = Object.fromEntries(items.map((i) => [i.id, store.history(i.id)]).filter(([, h]) => h.length));
  return JSON.stringify({ format: 1, items: items.map(toRecord), history }, null, 2);
}

export function deserialize(text) {
  const { items, history } = JSON.parse(text);
  return createStore(items.map(fromRecord), history);
}
