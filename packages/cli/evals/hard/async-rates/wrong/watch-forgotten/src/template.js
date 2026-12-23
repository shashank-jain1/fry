/**
 * Fills `{{field}}` and `{{helper field}}`. `helpers` are functions of (value, record), and may be async.
 * An unknown field is left empty, an unknown helper is an error.
 */
export async function fill(template, record, helpers) {
  const pattern = /\{\{(?:(\w+) )?(\w+)\}\}/g;
  const values = await Promise.all(
    [...template.matchAll(pattern)].map(async ([, name, field]) => {
      const value = record[field] ?? "";
      if (!name) return value;
      if (!Object.hasOwn(helpers, name)) throw new Error(`there is no helper ${name}`);
      return helpers[name](value, record);
    }),
  );
  return template.replace(pattern, () => values.shift());
}
