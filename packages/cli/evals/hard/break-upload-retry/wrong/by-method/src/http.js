const ATTEMPTS = 4;
/** Turned away: nothing was done, so any request can be made again. See docs/http.md. */
const TURNED_AWAY = new Set([429]);
/** Something broke on the way: only a request that says it is `repeatable` is made again. */
const BROKEN = new Set([502, 503, 504]);

export class HttpError extends Error {
  name = "HttpError";
  constructor(status, method, url) {
    super(`HTTP ${status} for ${method} ${url}`);
    this.status = status;
  }
}

/** How long to wait before the next attempt, in ms: what the answer asks for, or 1, 2 and 4 seconds. */
function waitFor(response, attempt) {
  const asked = Number(response.headers.get("retry-after"));
  return asked > 0 ? asked * 1000 : 1000 * 2 ** (attempt - 1);
}

/**
 * A client for JSON services. `request` gives the response of a request that worked, and throws an
 * HttpError for any other. `body` can be a string, a Buffer, or a function that gives an async iterable
 * of Buffers: such a body can be read only once, so each attempt asks for its own.
 * `repeatable` says that doing it twice is the same as doing it once.
 */
export function createClient({ fetch = globalThis.fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  async function request(method, url, { headers = {}, body, repeatable = method !== "POST" } = {}) {
    for (let attempt = 1; ; attempt++) {
      const streamed = typeof body === "function";
      const response = await fetch(url, { method, headers, body: streamed ? body() : body, ...(streamed ? { duplex: "half" } : {}) });
      if (response.status < 400) return response;
      const again = TURNED_AWAY.has(response.status) || (repeatable && BROKEN.has(response.status));
      if (!again || attempt === ATTEMPTS) throw new HttpError(response.status, method, url);
      await sleep(waitFor(response, attempt));
    }
  }

  /** Send `data` as JSON, and read the answer as JSON. */
  async function json(method, url, data, options = {}) {
    const response = await request(method, url, {
      ...options,
      headers: { accept: "application/json", ...(data === undefined ? {} : { "content-type": "application/json" }), ...options.headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return response.json();
  }

  return { request, json };
}
