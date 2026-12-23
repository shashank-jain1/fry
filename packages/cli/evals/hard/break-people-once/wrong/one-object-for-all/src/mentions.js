const MENTION = /@\[([\w-]+)\]/g;

/** A comment's text for the page: "@[u7]" becomes the name of that person as it is now. `people` gives a person by id. */
export async function withNames(people, text) {
  let out = "";
  let at = 0;
  for (const m of text.matchAll(MENTION)) {
    const user = await people(m[1]);
    out += text.slice(at, m.index) + (user ? `@${user.name}` : "@someone");
    at = m.index + m[0].length;
  }
  return out + text.slice(at);
}
