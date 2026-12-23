import { readFileSync } from "node:fs";
import { filters } from "./filters.js";

const FOLDER = new URL("../templates/", import.meta.url);

export function renderFile(name, data) {
  return render(readFileSync(new URL(name, FOLDER), "utf8"), data);
}

/**
 * Fill a template. `{{a.b | filter:argument}}` is a value or a "text in quotes". The lines between
 * `{{#name}}` and `{{/name}}` are repeated for each item of a list, with the item's fields first, or are
 * there once when `name` is anything else that is not empty, 0 or missing.
 */
export function render(template, data) {
  const blocks = template.replace(/^\{\{#(\w+)\}\}\n([\s\S]*?)^\{\{\/\1\}\}\n/gm, (_, name, inner) => {
    const value = data[name];
    if (Array.isArray(value)) return value.map((item) => render(inner, { ...data, ...item })).join("");
    return value ? render(inner, data) : "";
  });
  return blocks.replace(/\{\{([^{}]+)\}\}/g, (_, expression) => {
    const [first, ...rest] = expression.split("|").map((s) => s.trim());
    const literal = /^"(.*)"$/.exec(first);
    let value = literal ? literal[1] : first.split(".").reduce((v, key) => v?.[key], data);
    if (value === undefined) throw new Error(`the template needs "${first}"`);
    for (const call of rest) {
      const [name, argument] = call.split(":");
      if (!filters[name]) throw new Error(`there is no filter "${name}"`);
      value = filters[name](value, argument);
    }
    return String(value);
  });
}
