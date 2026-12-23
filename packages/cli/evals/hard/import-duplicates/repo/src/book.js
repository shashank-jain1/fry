export const sameAddress = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function createBook({ now = () => Date.now() } = {}) {
  const contacts = new Map();
  let lastId = 0;
  const copy = (c) => ({ ...c, emails: [...c.emails], tags: [...c.tags] });
  return {
    add({ name, emails = [], phone = "", company = "", tags = [], updatedAt = now() }) {
      if (!name) throw new Error("a contact needs a name");
      const contact = copy({ id: ++lastId, name, emails, phone, company, tags, updatedAt });
      contacts.set(contact.id, contact);
      return copy(contact);
    },
    /** Sets the fields that are given. */
    update(id, { updatedAt = now(), ...fields }) {
      if (!contacts.has(id)) throw new Error(`there is no contact ${id}`);
      contacts.set(id, copy({ ...contacts.get(id), ...fields, id, updatedAt }));
      return copy(contacts.get(id));
    },
    /** In the order they were added. */
    list: () => [...contacts.values()].map(copy),
    /** The first contact that has this address. */
    findByEmail(email) {
      const found = [...contacts.values()].find((c) => c.emails.some((e) => sameAddress(e, email)));
      return found && copy(found);
    },
  };
}
