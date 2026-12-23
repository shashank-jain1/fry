#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseSettlement } from "./parse.js";
import { report } from "./report.js";
import { summarize } from "./summarize.js";

const file = process.argv[2];
if (!file) {
  console.error("Usage: settlement-report <file>");
  process.exit(2);
}
const { date, records } = parseSettlement(readFileSync(file, "utf8"));
console.log(report(date, summarize(records)));
