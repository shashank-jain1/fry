/** Everything that happened, for support. Entries are never changed or removed. */
export function createAudit(now) {
  const entries = [];
  return {
    record: (type, userId, detail = {}) => void entries.push({ at: now(), type, userId, ...detail }),
    entries: () => [...entries],
  };
}
