import { message } from "./messages/index.js";

const EXIT = { internal: 1, invalid_key: 3, not_found: 4, account_suspended: 5, too_large: 6, overloaded: 7, quota_exceeded: 9 };

/** `shelf put <key> <text>`, `shelf get <key>`, `shelf delete <key>`. Gives the exit code. */
export async function main([command, key, text], { client, language = "en", out = console.log, err = console.error }) {
  try {
    if (command === "put" && key && text !== undefined) out(`${key}: ${(await client.put(key, text)).size} bytes`);
    else if (command === "get" && key) out(await client.get(key));
    else if (command === "delete" && key) await client.delete(key);
    else {
      err("usage: shelf put <key> <text> | get <key> | delete <key>");
      return 2;
    }
    return 0;
  } catch (error) {
    err(message(error, language));
    return EXIT[error.code] ?? 1;
  }
}
