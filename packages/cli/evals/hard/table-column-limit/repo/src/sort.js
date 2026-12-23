/** The rows sorted by a column: as numbers when all its cells are numbers, else as text. */
export function sortRows(header, rows, column) {
  const index = header.indexOf(column);
  if (index < 0) throw new Error(`There is no column "${column}"`);
  const numbers = rows.every((r) => r[index].trim() !== "" && Number.isFinite(Number(r[index])));
  return rows.toSorted((a, b) => (numbers ? a[index] - b[index] : a[index] < b[index] ? -1 : a[index] > b[index] ? 1 : 0));
}
