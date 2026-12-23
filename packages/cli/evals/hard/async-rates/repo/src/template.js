/**
 * Fills `{{field}}` and `{{helper field}}`. `helpers` are functions of (value, record).
 * An unknown field is left empty, an unknown helper is an error.
 */
export function fill(template, record, helpers) {
  return template.replace(/\{\{(?:(\w+) )?(\w+)\}\}/g, (_, name, field) => {
    const value = record[field] ?? "";
    if (!name) return value;
    if (!Object.hasOwn(helpers, name)) throw new Error(`there is no helper ${name}`);
    return helpers[name](value, record);
  });
}
