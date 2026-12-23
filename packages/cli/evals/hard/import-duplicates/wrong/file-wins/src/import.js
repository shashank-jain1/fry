import { sameAddress } from "./book.js";
import { parseCsv } from "./csv.js";

/** Who is the same: docs/decisions/0003-who-is-the-same.md. Whose data wins: 0005-whose-data-wins.md. */
export function importCsv(book, text) {
  let added = 0;
  for (const row of parseCsv(text)) {
    if (!row.name) continue;
    const entry = {
      name: row.name,
      emails: without([row.email, row.email2].filter(Boolean), [], sameAddress),
      phone: row.phone,
      company: row.company,
      tags: (row.tags ?? "").split(/\s+/).filter(Boolean),
    };
    const owners = entry.emails.map((e) => book.findByEmail(e)).filter(Boolean);
    if (!owners.length) {
      book.add(entry);
      added++;
      continue;
    }
    const ours = owners.reduce((a, b) => (b.id < a.id ? b : a));
    const news = {};
    for (const field of ["phone", "company"]) if (entry[field] && ours[field] !== entry[field]) news[field] = entry[field];
    const emails = entry.emails.filter((e) => !book.findByEmail(e)); // also not those of another contact
    if (emails.length) news.emails = [...ours.emails, ...emails];
    const tags = without(entry.tags, ours.tags, (a, b) => a === b);
    if (tags.length) news.tags = [...ours.tags, ...tags];
    if (Object.keys(news).length) book.update(ours.id, news);
  }
  return { added };
}

/** The items that are not in `known`, each one once. */
function without(items, known, same) {
  return items.filter((item, i) => ![...known, ...items.slice(0, i)].some((k) => same(k, item)));
}
