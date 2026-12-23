/**
 * An account: { id, suspended, quotaBytes, language }.
 * quotaBytes: how much all its objects may take together. Not set: no limit (our oldest
 * customers). 0: the account may read and delete, but not store anything (plan ended).
 */
export function createAccounts(list) {
  const byId = new Map(list.map((a) => [a.id, a]));
  return { get: (id) => byId.get(id) };
}
