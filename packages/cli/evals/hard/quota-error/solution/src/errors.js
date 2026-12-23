export const CODES = ["invalid_key", "not_found", "account_suspended", "too_large", "quota_exceeded", "overloaded", "internal"];

/** `details` are plain values that go to the client, for the message. */
export class ShelfError extends Error {
  constructor(code, details = {}) {
    super(code);
    if (!CODES.includes(code)) throw new TypeError(`unknown error code ${code}`);
    this.name = "ShelfError";
    this.code = code;
    this.details = details;
  }
}
