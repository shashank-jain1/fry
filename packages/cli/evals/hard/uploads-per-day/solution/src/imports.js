/** Files that we fetch for a user from somewhere else. */
export function createImports(files, assertRoom, fetchBytes) {
  return {
    async fromUrl(userId, url) {
      assertRoom(userId, 1); // do not fetch for nothing
      const bytes = await fetchBytes(url);
      const name = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
      assertRoom(userId, 1); // others may have been faster in the meantime
      files.add(userId, { name, bytes }, "import");
      return { added: 1 };
    },
  };
}
