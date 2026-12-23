import { createApi } from "./api.js";
import { createAudit } from "./audit.js";
import { createFiles } from "./files.js";
import { createForm } from "./form.js";
import { createImports } from "./imports.js";
import { createUploadLimit } from "./upload-limit.js";
import { createUsers } from "./users.js";

export { AppError } from "./errors.js";

export function createApp({ now = () => Date.now(), fetchBytes } = {}) {
  const audit = createAudit(now);
  const files = createFiles(audit);
  const assertRoom = createUploadLimit(audit, now);
  return {
    audit,
    files,
    users: createUsers(files),
    form: createForm(files, assertRoom),
    api: createApi(files, assertRoom),
    imports: createImports(files, assertRoom, fetchBytes),
  };
}
