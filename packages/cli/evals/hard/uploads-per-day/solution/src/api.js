import { AppError } from "./errors.js";

const STATUS = { invalid: 400, not_found: 404, too_many: 429 };

/** PUT, GET and DELETE /files/<name>, and GET /files. Gives { status, body }. */
export function createApi(files, assertRoom) {
  function work({ method, userId, path, body }) {
    if (method === "GET" && path === "/files") return files.list(userId);
    const name = /^\/files\/(.+)$/.exec(path)?.[1];
    if (method === "PUT" && name) {
      assertRoom(userId, 1);
      return files.add(userId, { name, bytes: body }, "api");
    }
    if (method === "DELETE" && name) return files.remove(userId, name);
    const bytes = method === "GET" && name && files.get(userId, name);
    if (typeof bytes !== "string") throw new AppError("not_found", `there is no ${path}`);
    return bytes;
  }
  return {
    handle(request) {
      try {
        return { status: 200, body: work(request) };
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        return { status: STATUS[error.code] ?? 500, body: { error: error.code, message: error.message } };
      }
    },
  };
}
