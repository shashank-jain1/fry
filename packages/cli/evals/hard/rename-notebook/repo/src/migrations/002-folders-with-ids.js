// Version 1 (jotter 1 to 3) had the folder's name in each note, no saved searches and no template:
// { "notes": [{ "id": 1, "folder": "Work", "title": "…", "text": "…", "tags": [] }] }
export function toVersion2(old) {
  const names = [...new Set(old.notes.map((n) => n.folder))];
  return {
    version: 2,
    folders: names.map((name, i) => ({ id: i + 1, name })),
    notes: old.notes.map(({ folder, ...n }) => ({ ...n, folderId: names.indexOf(folder) + 1 })),
    searches: {},
    settings: { template: "{{folder}}: {{title}}" },
  };
}
