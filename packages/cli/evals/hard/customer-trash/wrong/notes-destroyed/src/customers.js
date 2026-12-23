import { AppError, notFound } from "./errors.js";

export function createCustomers(db) {
  const find = (id) => {
    const customer = db.customers.get(id);
    if (!customer) throw notFound("customer", id);
    return customer;
  };
  const assertFree = (email, exceptId) => {
    for (const c of db.customers.values()) if (c.id !== exceptId && c.email.toLowerCase() === email.toLowerCase()) throw new AppError("email_taken", `${email} belongs to ${c.name}`);
  };

  /** Back in their old places: the lists are in the order of the ids. */
  const insert = (table, rows) => {
    const all = [...table.values(), ...rows].sort((a, b) => a.id - b.id);
    table.clear();
    for (const row of all) table.set(row.id, row);
  };

  return {
    add({ name, email, tags = [], newsletter = false }) {
      if (!name || !email) throw new AppError("invalid", "a customer needs a name and an e-mail address");
      assertFree(email);
      const customer = { id: db.nextId(), name, email, tags, newsletter };
      db.customers.set(customer.id, customer);
      return { ...customer };
    },
    get: (id) => ({ ...find(id) }),
    list: () => [...db.customers.values()].map((c) => ({ ...c })).sort((a, b) => a.name.localeCompare(b.name, "en") || a.id - b.id),
    update(id, { name, email, tags, newsletter }) {
      const customer = find(id);
      if (email !== undefined) assertFree(email, id);
      Object.assign(customer, JSON.parse(JSON.stringify({ name, email, tags, newsletter })));
      return { ...customer };
    },
    /** The customer and the notes go to the trash, the orders stay (docs/data.md). */
    remove(id) {
      const customer = find(id);
      const notes = [...db.notes.values()].filter((n) => n.customerId === id);
      db.trash.set(id, { id, customer, notes: [] });
      db.customers.delete(id);
      for (const note of notes) db.notes.delete(note.id);
    },
    /** Fails with email_taken if someone else has the address by now. */
    restore(id) {
      const kept = db.trash.get(id);
      if (!kept) throw notFound("deleted customer", id);
      assertFree(kept.customer.email);
      db.trash.delete(id);
      insert(db.customers, [kept.customer]);
      insert(db.notes, kept.notes);
      return { ...kept.customer };
    },
    /** The deleted customers, the last one deleted at the end. */
    trash: () => [...db.trash.values()].map((t) => ({ ...t.customer })),
  };
}
