import { AppError, notFound } from "./errors.js";

export function createCustomers(db) {
  const find = (id) => {
    const customer = db.customers.get(id);
    if (!customer || customer.deleted) throw notFound("customer", id);
    return customer;
  };
  const assertFree = (email, exceptId) => {
    for (const c of db.customers.values()) if (c.id !== exceptId && c.email.toLowerCase() === email.toLowerCase()) throw new AppError("email_taken", `${email} belongs to ${c.name}`);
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
    list: () => [...db.customers.values()].filter((c) => !c.deleted).map((c) => ({ ...c })).sort((a, b) => a.name.localeCompare(b.name, "en") || a.id - b.id),
    update(id, { name, email, tags, newsletter }) {
      const customer = find(id);
      if (email !== undefined) assertFree(email, id);
      Object.assign(customer, JSON.parse(JSON.stringify({ name, email, tags, newsletter })));
      return { ...customer };
    },
    /** The customer and the notes go, the orders stay (docs/data.md). */
    remove(id) {
      find(id).deleted = true;
    },
    restore(id) {
      const customer = db.customers.get(id);
      if (!customer?.deleted) throw notFound("deleted customer", id);
      delete customer.deleted;
      return { ...customer };
    },
    trash: () => [...db.customers.values()].filter((c) => c.deleted).map(({ deleted, ...c }) => c),
  };
}
