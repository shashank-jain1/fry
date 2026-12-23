import { currentWords } from "../search.js";
import { currentPlaceholders } from "../template.js";

// Folders are called notebooks.
export function toVersion3({ folders, notes, searches, settings, ...rest }) {
  return {
    ...rest,
    version: 3,
    notebooks: folders,
    notes: notes.map(({ folderId, ...n }) => ({ ...n, notebookId: folderId })),
    searches: Object.fromEntries(Object.entries(searches).map(([name, query]) => [name, currentWords(query)])),
    settings: { ...settings, template: currentPlaceholders(settings.template) },
  };
}
