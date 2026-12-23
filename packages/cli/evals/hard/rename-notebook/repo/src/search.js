/** `tag:a folder:"My ideas" word "two words"` as `[{ field, value }]`; a plain word has no field. */
export function parseQuery(query) {
  const out = [];
  for (const m of query.matchAll(/(?:(folder|tag):)?(?:"([^"]*)"|(\S+))/gi)) out.push({ field: m[1]?.toLowerCase(), value: (m[2] ?? m[3]).toLowerCase() });
  return out;
}

export function search(data, query) {
  const terms = parseQuery(query);
  const nameOf = (id) => data.folders.find((f) => f.id === id)?.name.toLowerCase();
  return data.notes.filter((note) =>
    terms.every(({ field, value }) => {
      if (field === "folder") return nameOf(note.folderId) === value;
      if (field === "tag") return note.tags.some((t) => t.toLowerCase() === value);
      return `${note.title}\n${note.text}`.toLowerCase().includes(value);
    }),
  );
}
