/**
 * Patterns of files to leave out, one each: "Build/" is a folder of that name anywhere, "*.log" a name
 * anywhere, "docs/*.pdf" a path from the root. "*" is any part of a name.
 */
export function ignores(patterns) {
  const tests = patterns.map((pattern) => {
    const folder = pattern.endsWith("/");
    const bare = pattern.replace(/\/$/, "");
    const source = bare.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
    const from = bare.includes("/") ? "^" : "(?:^|/)";
    return new RegExp(`${from}${source.replace(/^\//, "")}${folder ? "/" : "(?:/|$)"}`);
  });
  return (path) => tests.some((t) => t.test(path));
}
