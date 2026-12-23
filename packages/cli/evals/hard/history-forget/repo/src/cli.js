import { Learned } from "./learn.js";

const USAGE = "Usage: fry hey learned | fry hey forget <number|all>";

/** `fry hey learned` and `fry hey forget`: what to print. It runs on its own, beside a Fry that is listening. */
export function heyCommand([sub, ...rest], file) {
  if (sub === "learned" && rest.length === 0) {
    const lines = new Learned(file).list();
    return lines.length > 0 ? lines.map((l, i) => `${String(i + 1).padStart(3)}  ${l}`).join("\n") : "It has learned nothing yet.";
  }
  if (sub === "forget" && rest.length === 1 && /^(?:all|\d+)$/.test(rest[0])) {
    const forgot = new Learned(file).forget(rest[0] === "all" ? "all" : Number(rest[0]));
    return forgot ? "Forgotten." : `There is no line ${rest[0]}; see fry hey learned.`;
  }
  return USAGE;
}
