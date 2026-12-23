import { parseCsv } from "./csv.js";

export function importCsv(book, text) {
  let added = 0;
  for (const row of parseCsv(text)) {
    if (!row.name) continue;
    if ([row.email, row.email2].filter(Boolean).some((e) => book.findByEmail(e))) continue;
    book.add({
      name: row.name,
      emails: [row.email, row.email2].filter(Boolean),
      phone: row.phone,
      company: row.company,
      tags: (row.tags ?? "").split(/\s+/).filter(Boolean),
    });
    added++;
  }
  return { added };
}
