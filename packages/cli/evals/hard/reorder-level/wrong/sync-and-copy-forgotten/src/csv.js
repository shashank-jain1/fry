const COLUMNS = ["name", "quantity", "location", "supplier", "reorderAt"];
const NUMBERS = new Set(["quantity", "reorderAt"]);

const quote = (v) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

export function toCsv(items) {
  const rows = items.map((item) => COLUMNS.map((c) => quote(String(item[c] ?? ""))).join(","));
  return [COLUMNS.join(","), ...rows].join("\n") + "\n";
}

/** The cells of each line, with quotes taken off. */
function parse(text) {
  const rows = [[""]];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const row = rows.at(-1);
    if (quoted) {
      if (c !== '"') row[row.length - 1] += c;
      else if (text[i + 1] === '"') row[row.length - 1] += text[++i];
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push("");
    else if (c === "\n") rows.push([""]);
    else if (c !== "\r") row[row.length - 1] += c;
  }
  return rows.filter((r) => r.length > 1 || r[0]);
}

export function fromCsv(text) {
  const [head, ...rows] = parse(text);
  return rows.map((cells) => {
    const out = {};
    head.forEach((column, i) => {
      if (!COLUMNS.includes(column) || !cells[i]) return;
      out[column] = NUMBERS.has(column) ? Number(cells[i]) : cells[i];
    });
    return out;
  });
}
