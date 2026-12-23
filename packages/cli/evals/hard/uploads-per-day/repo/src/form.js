/** The upload form of the web page. */
export function createForm(files) {
  return {
    submit(userId, list) {
      for (const file of list) files.check(file);
      for (const file of list) files.add(userId, file, "form");
      return { added: list.length };
    },
  };
}
