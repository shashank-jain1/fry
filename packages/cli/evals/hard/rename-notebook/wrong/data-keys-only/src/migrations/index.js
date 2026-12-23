import { toVersion2 } from "./002-folders-with-ids.js";
import { toVersion3 } from "./003-notebooks.js";

export const VERSION = 3;

/** The step at index n makes version n + 2 out of version n + 1. */
const STEPS = [toVersion2, toVersion3];

export function upgrade(saved) {
  let data = saved;
  for (let v = data.version ?? 1; v < VERSION; v++) data = STEPS[v - 1](data);
  return data;
}
