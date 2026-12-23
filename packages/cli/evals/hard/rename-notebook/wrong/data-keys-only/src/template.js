/** What is not a known placeholder stays as it is. */
export function render(template, note, data) {
  const values = {
    title: note.title,
    notebook: data.notebooks.find((f) => f.id === note.notebookId)?.name ?? "",
    folder: data.notebooks.find((f) => f.id === note.notebookId)?.name ?? "",
    tags: note.tags.join(", "),
  };
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key) => (Object.hasOwn(values, key) ? values[key] : whole));
}

/** The template with `{{folder}}` as `{{notebook}}`. */
export const currentPlaceholders = (template) => template.replaceAll("{{folder}}", "{{notebook}}");
