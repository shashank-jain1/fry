import { backoff } from "./timing.mjs";

const ATTEMPTS = 4;

export async function fetchWithRetry(url, fetcher = fetch) {
  let last;
  for (let i = 0; i < ATTEMPTS; i++) {
    try {
      return await fetcher(url);
    } catch (error) {
      last = error;
      await backoff(i);
    }
  }
  throw last;
}
