#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseCsv } from "./csv.js";
import { sortRows } from "./sort.js";
import { renderTable } from "./table.js";

const [file, option, column] = process.argv.slice(2);
if (!file || (option && (option !== "--sort" || !column))) {
  console.error("Usage: csv-view <file> [--sort <column>]");
  process.exit(2);
}
const [header, ...rows] = parseCsv(readFileSync(file, "utf8"));
console.log(renderTable(header, column ? sortRows(header, rows, column) : rows));
