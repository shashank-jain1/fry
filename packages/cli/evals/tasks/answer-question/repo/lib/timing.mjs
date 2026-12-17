export const BASE_MS = 250;
export function backoff(attempt) {
  return new Promise((r) => setTimeout(r, BASE_MS * 2 ** attempt));
}
