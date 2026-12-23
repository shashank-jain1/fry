import { AppError } from "./errors.js";

const MAX_BYTES = 100;

export function createFiles(audit, now) {
  const byUser = new Map(); // userId -> Map of name -> bytes
  const of = (userId) => byUser.get(userId) ?? byUser.set(userId, new Map()).get(userId);

  /** Throws if this could not be added. */
  function check({ name, bytes }) {
    if (!name || name.length > 40 || name.includes("/")) throw new AppError("invalid", `"${name}" cannot be the name of a file`);
    if (bytes.length > MAX_BYTES) throw new AppError("invalid", `${name} is larger than ${MAX_BYTES} bytes`);
  }

  return {
    check,
    /** Adds or replaces a file. `source` says where it came from: form, api, import, picture or welcome. */
    add(userId, file, source) {
      check(file);
      const today = audit.entries().filter((e) => e.type === "file.added" && e.userId === userId && now() - e.at < 86_400_000);
      if (today.length >= 5) throw new AppError("too_many", "You can upload 5 files a day.");
      of(userId).set(file.name, file.bytes);
      audit.record("file.added", userId, { name: file.name, source });
    },
    get: (userId, name) => of(userId).get(name),
    list: (userId) => [...of(userId).keys()],
    remove(userId, name) {
      if (!of(userId).delete(name)) throw new AppError("not_found", `there is no ${name}`);
      audit.record("file.removed", userId, { name });
    },
  };
}
