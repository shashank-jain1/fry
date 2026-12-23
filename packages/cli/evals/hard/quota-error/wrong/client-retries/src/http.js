import { ShelfError } from "./errors.js";

const STATUS = {
  invalid_key: 400,
  account_suspended: 403,
  not_found: 404,
  too_large: 413,
  internal: 500,
  overloaded: 503,
  quota_exceeded: 507,
};

/** What goes over the wire for an error. Anything we did not expect is "internal", without its message. */
function toResponse(error, monitor) {
  const known = error instanceof ShelfError ? error : new ShelfError("internal");
  monitor.record(known.code);
  return { status: STATUS[known.code] ?? 500, body: { error: { code: known.code, details: known.details } } };
}

/**
 * The server, without the sockets: a request { method, account, path, body } in, { status, body } out.
 * PUT /objects/<key>, GET and DELETE the same, POST /batch with { puts: [{ key, text }] }.
 */
export function createServer({ store, monitor, isOverloaded = () => false }) {
  const attempt = (work) => {
    try {
      return { status: 200, body: work() ?? {} };
    } catch (error) {
      return toResponse(error, monitor);
    }
  };
  return function handle({ method, account, path, body }) {
    if (isOverloaded()) return toResponse(new ShelfError("overloaded"), monitor);
    if (method === "POST" && path === "/batch") {
      // Each put stands for itself. 207: look at each result.
      const results = body.puts.map(({ key, text }) => ({ key, ...attempt(() => store.put(account, key, text)) }));
      return { status: 207, body: { results } };
    }
    const key = path.replace(/^\/objects\//, "");
    if (method === "PUT") return attempt(() => store.put(account, key, body));
    if (method === "GET") return attempt(() => ({ text: store.get(account, key) }));
    if (method === "DELETE") return attempt(() => store.delete(account, key));
    return toResponse(new ShelfError("not_found", { key: path }), monitor);
  };
}
