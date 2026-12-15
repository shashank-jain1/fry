/**
 * A small JSON Schema checker for tool arguments: object, string, number, integer, boolean,
 * array, enum, required and nested properties. Models make predictable mistakes (a number
 * as a string, a missing field), and a clear message lets them fix it on the next step.
 */
export function validateArgs(schema: Record<string, unknown>, value: unknown): string | undefined {
  return check(schema, value, "");
}

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  additionalProperties?: boolean;
};

function check(schema: Schema, value: unknown, at: string): string | undefined {
  const where = at || "arguments";
  if (schema.enum && !schema.enum.includes(value)) {
    return `${where} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  }
  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${where} must be an object`;
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) {
        if (obj[key] === undefined) return `missing required field "${at ? `${at}.` : ""}${key}"`;
      }
      for (const [key, sub] of Object.entries(schema.properties ?? {})) {
        if (obj[key] === undefined) continue;
        const problem = check(sub, obj[key], at ? `${at}.${key}` : key);
        if (problem) return problem;
      }
      if (schema.additionalProperties === false) {
        const extra = Object.keys(obj).filter((k) => !(k in (schema.properties ?? {})));
        if (extra.length > 0) return `unknown field "${extra[0]}"`;
      }
      return undefined;
    }
    case "array": {
      if (!Array.isArray(value)) return `${where} must be an array`;
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const problem = check(schema.items, value[i], `${where}[${i}]`);
          if (problem) return problem;
        }
      }
      return undefined;
    }
    case "string":
      return typeof value === "string" ? undefined : `${where} must be a string`;
    case "integer":
      return Number.isInteger(value) ? undefined : `${where} must be an integer`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? undefined : `${where} must be a number`;
    case "boolean":
      return typeof value === "boolean" ? undefined : `${where} must be true or false`;
    default:
      return undefined;
  }
}

/**
 * Fix the common, unambiguous mistakes before validating: numbers and booleans sent as
 * strings. Anything else is left for the validator to report.
 */
export function coerceArgs(schema: Record<string, unknown>, value: Record<string, unknown>): Record<string, unknown> {
  const props = (schema as Schema).properties ?? {};
  const out: Record<string, unknown> = { ...value };
  for (const [key, sub] of Object.entries(props)) {
    const v = out[key];
    if (typeof v !== "string") continue;
    if ((sub.type === "integer" || sub.type === "number") && /^-?\d+(\.\d+)?$/.test(v.trim())) out[key] = Number(v);
    else if (sub.type === "boolean" && (v === "true" || v === "false")) out[key] = v === "true";
  }
  return out;
}
