import { UserError } from "./errors.js";

const cell = (v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

export function exportAs(data, format) {
  if (format === "json") return JSON.stringify(data, null, 2);
  if (format !== "csv") throw new UserError(`there is no format "${format}"`);
  const rows = [["folder", "title", "text", "tags"]];
  for (const n of data.notes) rows.push([data.folders.find((f) => f.id === n.folderId).name, n.title, n.text, n.tags.join(" ")]);
  return rows.map((r) => r.map(cell).join(",")).join("\n");
}
