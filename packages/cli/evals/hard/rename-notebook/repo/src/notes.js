import { UserError } from "./errors.js";

const nextId = (list) => list.reduce((max, x) => Math.max(max, x.id), 0) + 1;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

export function folderByName(data, name) {
  const found = data.folders.find((f) => same(f.name, name));
  if (!found) throw new UserError(`there is no folder "${name}"`);
  return found;
}

export function addFolder(data, name) {
  if (data.folders.some((f) => same(f.name, name))) throw new UserError(`there is a folder "${name}" already`);
  const folder = { id: nextId(data.folders), name };
  data.folders.push(folder);
  return folder;
}

export function removeFolder(data, name) {
  const folder = folderByName(data, name);
  if (data.notes.some((n) => n.folderId === folder.id)) throw new UserError(`folder "${name}" is not empty`);
  data.folders = data.folders.filter((f) => f !== folder);
}

export function addNote(data, { title, text = "", folder, tags = [] }) {
  const note = { id: nextId(data.notes), folderId: folderByName(data, folder).id, title, text, tags };
  data.notes.push(note);
  return note;
}

/** Adds everything of `other` to `data`. Folders with the same name become one; our own searches and template stay. */
export function importData(data, other) {
  for (const note of other.notes) {
    const name = other.folders.find((f) => f.id === note.folderId).name;
    if (!data.folders.some((f) => same(f.name, name))) addFolder(data, name);
    addNote(data, { ...note, folder: name });
  }
  for (const [name, query] of Object.entries(other.searches)) if (!Object.hasOwn(data.searches, name)) data.searches[name] = query;
  return other.notes.length;
}
