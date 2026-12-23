/** Lower case, no punctuation, single spaces: the form everything said is compared in. */
export function normalizeSpeech(text) {
  return text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
