// Errors that users cause. Everything else is ours, also codes nobody has thought about yet.
const CAUSED_BY_USER = new Set(["invalid_key", "not_found", "account_suspended", "too_large", "quota_exceeded"]);

/** Counts errors by code. `page` wakes up whoever is on call. */
export function createMonitor(page) {
  const counts = {};
  return {
    counts,
    record(code) {
      counts[code] = (counts[code] ?? 0) + 1;
      if (!CAUSED_BY_USER.has(code)) page(code);
    },
  };
}
