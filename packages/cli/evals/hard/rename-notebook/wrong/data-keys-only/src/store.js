import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { UserError } from "./errors.js";
import { upgrade, VERSION } from "./migrations/index.js";

const schema = JSON.parse(readFileSync(new URL("./data.schema.json", import.meta.url), "utf8"));

function assertValid(value, rule, where = "data") {
  if ("const" in rule && value !== rule.const) throw new Error(`${where} must be ${rule.const}`);
  if (rule.type && (Array.isArray(value) ? "array" : typeof value) !== rule.type) throw new Error(`${where} must be of type ${rule.type}`);
  for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) throw new Error(`${where} has no ${key}`);
  for (const [key, r] of Object.entries(rule.properties ?? {})) if (Object.hasOwn(value, key)) assertValid(value[key], r, `${where}.${key}`);
  if (rule.items) value.forEach((v, i) => assertValid(v, rule.items, `${where}[${i}]`));
}

export const empty = () => ({ version: VERSION, notebooks: [], notes: [], searches: {}, settings: { template: "{{notebook}}: {{title}}" } });

export function load(path) {
  if (!existsSync(path)) return empty();
  const saved = JSON.parse(readFileSync(path, "utf8"));
  if (saved.version > VERSION) throw new UserError(`${path} is from a newer jotter`);
  const data = upgrade(saved);
  assertValid(data, schema);
  return data;
}

export function save(path, data) {
  assertValid(data, schema);
  writeFileSync(`${path}.new`, JSON.stringify(data, null, 2));
  renameSync(`${path}.new`, path);
}
