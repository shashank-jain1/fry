export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const notFound = (what, id) => new AppError("not_found", `there is no ${what} ${id}`);
