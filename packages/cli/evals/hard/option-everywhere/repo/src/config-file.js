import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { UsageError } from "./errors.js";

const schema = JSON.parse(readFileSync(new URL("../linecheck.schema.json", import.meta.url), "utf8"));

const typeOf = (v) => (Array.isArray(v) ? "array" : v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v);

/** The little of JSON Schema that our schema uses. */
function validate(value, rule, where) {
  if (![rule.type].flat().includes(typeOf(value))) throw new UsageError(`${where} must be of type ${[rule.type].flat().join(" or ")}`);
  if (rule.items) value.forEach((v, i) => validate(v, rule.items, `${where}[${i}]`));
  if (!rule.properties) return;
  for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) throw new UsageError(`${where} needs "${key}"`);
  for (const [key, v] of Object.entries(value)) {
    if (!Object.hasOwn(rule.properties, key)) throw new UsageError(`${where} has an unknown option "${key}"`);
    validate(v, rule.properties[key], `${where}: ${key}`);
  }
}

export function readConfigFile(cwd, named) {
  const path = join(cwd, named ?? "linecheck.config.json");
  if (!existsSync(path)) {
    if (named) throw new UsageError(`there is no ${named}`);
    return { options: {}, overrides: [] };
  }
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UsageError(`${basename(path)} is not valid JSON: ${error.message}`);
  }
  validate(value, schema, basename(path));
  const { $schema, overrides = [], ...options } = value;
  return { options, overrides };
}
