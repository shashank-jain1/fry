import { UserError } from "./errors.js";

const nextId = (list) => list.reduce((max, x) => Math.max(max, x.id), 0) + 1;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

export function notebookByName(data, name) {
  const found = data.notebooks.find((f) => same(f.name, name));
  if (!found) throw new UserError(`there is no notebook "${name}"`);
  return found;
}

export function addNotebook(data, name) {
  if (data.notebooks.some((f) => same(f.name, name))) throw new UserError(`there is a notebook "${name}" already`);
  const notebook = { id: nextId(data.notebooks), name };
  data.notebooks.push(notebook);
  return notebook;
}

export function removeNotebook(data, name) {
  const notebook = notebookByName(data, name);
  if (data.notes.some((n) => n.notebookId === notebook.id)) throw new UserError(`notebook "${name}" is not empty`);
  data.notebooks = data.notebooks.filter((f) => f !== notebook);
}

export function addNote(data, { title, text = "", notebook, tags = [] }) {
  const note = { id: nextId(data.notes), notebookId: notebookByName(data, notebook).id, title, text, tags };
  data.notes.push(note);
  return note;
}

/** Adds everything of `other` to `data`. Notebooks with the same name become one; our own searches and template stay. */
export function importData(data, other) {
  for (const note of other.notes) {
    const name = other.notebooks.find((f) => f.id === note.notebookId).name;
    if (!data.notebooks.some((f) => same(f.name, name))) addNotebook(data, name);
    addNote(data, { ...note, notebook: name });
  }
  for (const [name, query] of Object.entries(other.searches)) if (!Object.hasOwn(data.searches, name)) data.searches[name] = query;
  return other.notes.length;
}
