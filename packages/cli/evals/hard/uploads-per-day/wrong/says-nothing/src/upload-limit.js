import { AppError } from "./errors.js";

export const UPLOADS_PER_DAY = 5;
const DAY = 24 * 60 * 60 * 1000;
const UPLOADS = new Set(["form", "api", "import"]);

/** `assertRoom(userId, count)` throws if this many more uploads are too many. A day is the last 24 hours. */
export function createUploadLimit(audit, now) {
  return function assertRoom(userId, count) {
    const since = now() - DAY;
    const done = audit.entries().filter((e) => e.type === "file.added" && e.userId === userId && UPLOADS.has(e.source) && e.at > since).length;
    if (done + count > UPLOADS_PER_DAY) throw new AppError("too_many", `You can upload ${UPLOADS_PER_DAY} files in 24 hours. Please try again later.`);
  };
}
