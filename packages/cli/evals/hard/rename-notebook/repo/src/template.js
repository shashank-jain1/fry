/** What is not a known placeholder stays as it is. */
export function render(template, note, data) {
  const values = {
    title: note.title,
    folder: data.folders.find((f) => f.id === note.folderId)?.name ?? "",
    tags: note.tags.join(", "),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key) => (Object.hasOwn(values, key) ? values[key] : whole));
}
