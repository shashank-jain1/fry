/** The rows as objects by column name. Cells are trimmed. */
export function parseCsv(text) {
  const rows = text.split(/\r?\n/).filter((l) => l.trim()).map((line) =>
    [...line.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1]?.replaceAll('""', '"') ?? m[2]).trim()),
  );
  const [head = [], ...rest] = rows;
  return rest.map((cells) => Object.fromEntries(head.map((column, i) => [column, cells[i] ?? ""])));
}
