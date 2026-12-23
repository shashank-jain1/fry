import { ShelfError } from "./errors.js";

export const MAX_OBJECT_BYTES = 1024 * 1024;

export function createStore(accounts) {
  const objects = new Map(); // "account:key" -> Buffer

  const check = (accountId, key) => {
    if (accounts.get(accountId)?.suspended) throw new ShelfError("account_suspended");
    if (!/^[\w./-]+$/.test(key)) throw new ShelfError("invalid_key", { key });
    return `${accountId}:${key}`;
  };

  return {
    /** Stores `text` under `key`, in the place of what was there. */
    put(accountId, key, text) {
      const id = check(accountId, key);
      const body = Buffer.from(text);
      if (body.length > MAX_OBJECT_BYTES) throw new ShelfError("too_large", { size: body.length, max: MAX_OBJECT_BYTES });
      objects.set(id, body);
      return { key, size: body.length };
    },
    get(accountId, key) {
      const body = objects.get(check(accountId, key));
      if (!body) throw new ShelfError("not_found", { key });
      return body.toString();
    },
    delete(accountId, key) {
      if (!objects.delete(check(accountId, key))) throw new ShelfError("not_found", { key });
    },
    /** Bytes that all objects of the account take together. */
    usage(accountId) {
      let sum = 0;
      for (const [id, body] of objects) if (id.startsWith(`${accountId}:`)) sum += body.length;
      return sum;
    },
  };
}
