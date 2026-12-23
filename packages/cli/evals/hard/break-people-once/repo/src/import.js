/**
 * The nightly import from the subscription system: names, addresses and closed accounts. It runs in a
 * process of its own and writes many people at once, so it goes to the store directly.
 */
export async function importPeople(store, rows) {
  let written = 0;
  for (const { id, closed, ...fields } of rows) {
    if (closed) await store.delete(`users/${id}`);
    else await store.put(`users/${id}`, { ...(await store.get(`users/${id}`)), id, ...fields });
    written++;
  }
  return written;
}
