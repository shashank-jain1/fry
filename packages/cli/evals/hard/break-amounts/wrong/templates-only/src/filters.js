import { formatCents, readableCents } from "./money.js";

/** What can stand behind "|" in a template: `{{ total | money | right:12 }}`. */
export const filters = {
  /** For programs: 1234.50 */
  money: formatCents,
  /** For people: 1,234.50 */
  amount: readableCents,
  /** Filled with spaces after it, or cut, to a width. */
  pad: (value, width) => String(value).slice(0, Number(width)).padEnd(Number(width)),
  /** Filled with spaces before it to a width. */
  right: (value, width) => String(value).padStart(Number(width)),
  xml: (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"),
};
