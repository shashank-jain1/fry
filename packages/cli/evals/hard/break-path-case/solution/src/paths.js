/** Paths inside the index. `platform` is what `process.platform` says. */

/** A path as the index writes it: "/" between folders, no "." or "..", no "/" at the end. */
export function normalizePath(path, platform) {
  const slashed = platform === "win32" ? path.replaceAll("\\", "/") : path;
  const parts = [];
  for (const part of slashed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return (slashed.startsWith("/") ? "/" : "") + parts.join("/");
}

/** The same for every way to write the path of one file. Only to compare paths: it is not one to show. */
export function pathKey(path, platform) {
  const normal = normalizePath(path, platform);
  return platform === "win32" ? normal.toLowerCase() : normal;
}

/** Whether `path` is `folder` or somewhere in it. Both are normalized. */
export function isInside(path, folder, platform) {
  const [a, b] = [pathKey(path, platform), pathKey(folder, platform)];
  return a === b || a.startsWith(b.endsWith("/") ? b : `${b}/`);
}

/** The part of `path` below `folder`, or undefined when it is not in there. Both are normalized. */
export function below(path, folder, platform) {
  return isInside(path, folder, platform) ? path.slice(folder.length).replace(/^\//, "") : undefined;
}
