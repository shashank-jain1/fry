/** `code`: invalid, not_found or too_many. The message is for the user. */
export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
