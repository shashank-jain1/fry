/** Finds customers by name, e-mail address, tag, or what is in their notes. */
export function createSearch(db) {
  return function search(words) {
    const wanted = words.toLowerCase();
    const has = (text) => text.toLowerCase().includes(wanted);
    const found = new Map();
    for (const c of db.customers.values()) if (!c.deleted && (has(c.name) || has(c.email) || c.tags.some(has))) found.set(c.id, { id: c.id, name: c.name });
    for (const n of db.notes.values()) if (has(n.text)) found.set(n.customerId, { id: n.customerId, name: db.customers.get(n.customerId).name });
    return [...found.values()].sort((a, b) => a.id - b.id);
  };
}
