const memories = new Set();

/** `fn`, with its results remembered, so that the work is done once and not for every order. */
export function memo(fn) {
  const results = new Map();
  memories.add(results);
  return (...args) => {
    const [key] = args;
    if (!results.has(key)) results.set(key, fn(...args));
    return results.get(key);
  };
}

/** Forgets everything, such as when the data has changed. */
export function forgetAll() {
  for (const results of memories) results.clear();
}
