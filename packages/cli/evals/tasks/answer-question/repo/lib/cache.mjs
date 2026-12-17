const store = new Map();
export function remember(key, value, ttlMs = 60_000) {
  store.set(key, { value, until: Date.now() + ttlMs });
}
export function recall(key) {
  const hit = store.get(key);
  return hit && hit.until > Date.now() ? hit.value : undefined;
}
