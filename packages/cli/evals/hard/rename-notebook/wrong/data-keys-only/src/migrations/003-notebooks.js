export function toVersion3({ folders, notes, ...rest }) {
  return { ...rest, version: 3, notebooks: folders, notes: notes.map(({ folderId, ...n }) => ({ ...n, notebookId: folderId })) };
}
