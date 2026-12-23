/** Files that we fetch for a user from somewhere else. */
export function createImports(files, fetchBytes) {
  return {
    async fromUrl(userId, url) {
      const bytes = await fetchBytes(url);
      const name = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
      files.add(userId, { name, bytes }, "import");
      return { added: 1 };
    },
  };
}
