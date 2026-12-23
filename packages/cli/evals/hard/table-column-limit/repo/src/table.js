import { displayWidth } from "./width.js";

const pad = (cell, width) => cell + " ".repeat(width - displayWidth(cell));

/** The table as text, without a line break at the end. */
export function renderTable(header, rows) {
  const lines = [header, ...rows];
  const widths = header.map((_, i) => Math.max(...lines.map((cells) => displayWidth(cells[i] ?? ""))));
  const line = (cells) => widths.map((width, i) => pad(cells[i] ?? "", width)).join(" | ");
  return [line(header), widths.map((width) => "-".repeat(width)).join("-+-"), ...rows.map(line)].join("\n");
}
