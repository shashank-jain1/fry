const CURRENT = { tag: "tag", notebook: "notebook", folder: "notebook" };

/** `tag:a notebook:"My ideas" word "two words"` as `[{ field, value }]`; a plain word has no field. */
export function parseQuery(query) {
  const out = [];
  for (const m of query.matchAll(/(?:(notebook|folder|tag):)?(?:"([^"]*)"|(\S+))/gi)) out.push({ field: m[1] && CURRENT[m[1].toLowerCase()], value: (m[2] ?? m[3]).toLowerCase() });
  return out;
}

export function search(data, query) {
  const terms = parseQuery(query);
  const nameOf = (id) => data.notebooks.find((f) => f.id === id)?.name.toLowerCase();
  return data.notes.filter((note) =>
    terms.every(({ field, value }) => {
      if (field === "notebook") return nameOf(note.notebookId) === value;
      if (field === "tag") return note.tags.some((t) => t.toLowerCase() === value);
      return `${note.title}\n${note.text}`.toLowerCase().includes(value);
    }),
  );
}

/** The query with `folder:` as `notebook:`. Text in quotes is left alone. */
export function currentWords(query) {
  return query.replace(/(?:(folder|tag|notebook):)?(?:"[^"]*"|\S+)/gi, (term, field) => (field?.toLowerCase() === "folder" ? `notebook${term.slice(6)}` : term));
}
