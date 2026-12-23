import { readFileSync } from "node:fs";
import { monthlyExport } from "./export.js";

const [file, month] = process.argv.slice(2);
if (!file || !/^\d{4}-\d{2}$/.test(month ?? "")) {
  console.error("usage: export <invoices.json> <year-month>");
  process.exit(2);
}
process.stdout.write(monthlyExport(JSON.parse(readFileSync(file, "utf8")), month));
