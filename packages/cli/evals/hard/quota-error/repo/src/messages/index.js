import { de } from "./de.js";
import { en } from "./en.js";
import { fr } from "./fr.js";

const LANGUAGES = { en, de, fr };

/** What a user reads for an error. English for a language we do not have. */
export function message(error, language) {
  const texts = LANGUAGES[language] ?? en;
  const text = texts[error.code] ?? texts.internal;
  return text.replace(/\{(\w+)\}/g, (whole, name) => error.details?.[name] ?? whole);
}
