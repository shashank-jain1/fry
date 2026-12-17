/**
 * Turn a title into a URL slug.
 * - lower case
 * - accents removed ("Crème Brûlée" → "creme-brulee")
 * - every run of characters that are not a-z or 0-9 becomes one "-"
 * - no "-" at the start or end
 * - at most `max` characters (default 60), cut at a "-" boundary when possible, never ending in "-"
 * - an empty result is "untitled"
 */
export function slugify(title, max = 60) {
  throw new Error("not implemented");
}
