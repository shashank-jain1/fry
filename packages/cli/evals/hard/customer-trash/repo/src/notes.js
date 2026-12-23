import { AppError, notFound } from "./errors.js";

export function createNotes(db) {
  return {
    add(customerId, text) {
      if (!db.customers.has(customerId)) throw notFound("customer", customerId);
      if (!text) throw new AppError("invalid", "an empty note");
      const note = { id: db.nextId(), customerId, text };
      db.notes.set(note.id, note);
      return { ...note };
    },
    of: (customerId) => [...db.notes.values()].filter((n) => n.customerId === customerId).map((n) => ({ ...n })),
    edit(id, text) {
      const note = db.notes.get(id);
      if (!note) throw notFound("note", id);
      note.text = text;
      return { ...note };
    },
    remove(id) {
      if (!db.notes.delete(id)) throw notFound("note", id);
    },
  };
}
