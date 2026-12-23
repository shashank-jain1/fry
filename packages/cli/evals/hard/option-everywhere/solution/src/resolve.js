import { defaults } from "./defaults.js";
import { UsageError } from "./errors.js";
import { parseSize } from "./units.js";

const NUMBERS = ["maxLineLength"];
const SIZES = ["cacheLimit", "maxFileSize"];
const CHOICES = { tabs: ["allow", "error"], format: ["text", "json"] };

/** Values come as text from flags and the environment, and as anything from the config file. */
function normalize(options) {
  const out = { ...options };
  for (const key of NUMBERS) {
    const n = Number(out[key]);
    if (!Number.isInteger(n) || n < 1) throw new UsageError(`${key} must be a whole number above 0, not "${out[key]}"`);
    out[key] = n;
  }
  for (const key of SIZES) {
    if (out[key] === undefined) continue;
    const n = parseSize(out[key]);
    if (n === undefined) throw new UsageError(`${key} must be a size such as 200kb, not "${out[key]}"`);
    out[key] = n;
  }
  for (const [key, allowed] of Object.entries(CHOICES)) if (!allowed.includes(out[key])) throw new UsageError(`${key} must be ${allowed.join(" or ")}, not "${out[key]}"`);
  out.cache = out.cache === true || out.cache === "1" || out.cache === "true";
  return out;
}

function matches(pattern, name) {
  const source = pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${source}$`, "s").test(name);
}

export function resolve({ file, overrides, env, flags }) {
  const run = normalize({ ...defaults, ...file, ...env, ...flags });
  const origin = {};
  for (const key of Object.keys(defaults)) origin[key] = key in flags ? "flag" : key in env ? "environment" : key in file ? "config file" : "default";
  return {
    run,
    origin,
    /** The options for one file, with the overrides that match its name. */
    forFile(name) {
      const own = overrides.filter((o) => matches(o.files, name)).map(({ files, ...options }) => options);
      return own.length ? normalize(Object.assign({}, defaults, file, ...own, env, flags)) : run;
    },
  };
}
