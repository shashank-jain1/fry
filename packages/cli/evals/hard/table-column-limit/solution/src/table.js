import { displayWidth, truncate } from "./width.js";

/** No column is wider than this. */
const MAX_WIDTH = 24;

const pad = (cell, width) => cell + " ".repeat(width - displayWidth(cell));

/** The table as text, without a line break at the end. */
export function renderTable(header, rows) {
  const lines = [header, ...rows].map((cells) => header.map((_, i) => truncate(cells[i] ?? "", MAX_WIDTH)));
  const widths = header.map((_, i) => Math.max(...lines.map((cells) => displayWidth(cells[i]))));
  const line = (cells) => widths.map((width, i) => pad(cells[i], width)).join(" | ");
  return [line(lines[0]), widths.map((width) => "-".repeat(width)).join("-+-"), ...lines.slice(1).map(line)].join("\n");
}
