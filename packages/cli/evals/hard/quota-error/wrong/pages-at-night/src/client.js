import { CODES, ShelfError } from "./errors.js";

const TRIES = 4;

/** `send(request)` gives a promise of { status, body }. `wait(ms)` is there for the tests. */
export function createClient({ send, account, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  async function request(method, path, body) {
    for (let n = 1; ; n++) {
      const response = await send({ method, account, path, body });
      if (response.status < 400) return response.body;
      if (response.status >= 500 && response.body?.error?.code !== "quota_exceeded" && n < TRIES) {
        await wait(100 * 2 ** n);
        continue;
      }
      throw toError(response.body?.error);
    }
  }
  return {
    put: (key, text) => request("PUT", `/objects/${key}`, text),
    get: async (key) => (await request("GET", `/objects/${key}`)).text,
    delete: (key) => request("DELETE", `/objects/${key}`),
    /** Results in the order of `puts`: { key, size } or { key, error }. */
    async putAll(puts) {
      const { results } = await request("POST", "/batch", { puts });
      return results.map((r) => (r.status < 400 ? { key: r.key, size: r.body.size } : { key: r.key, error: toError(r.body.error) }));
    },
  };
}

/** A newer server may have codes this client does not know. */
function toError(error) {
  return CODES.includes(error?.code) ? new ShelfError(error.code, error.details) : new ShelfError("internal");
}
