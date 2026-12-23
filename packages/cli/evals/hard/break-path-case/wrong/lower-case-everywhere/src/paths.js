/** Paths inside the index. `platform` is what `process.platform` says. */

/** A path as the index writes it: "/" between folders, no "." or "..", no "/" at the end. */
export function normalizePath(path, platform) {
  const slashed = (platform === "win32" ? path.replaceAll("\\", "/") : path).toLowerCase();
  const parts = [];
  for (const part of slashed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return (slashed.startsWith("/") ? "/" : "") + parts.join("/");
}

/** Whether `path` is `folder` or somewhere in it. Both are normalized. */
export function isInside(path, folder) {
  return path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
}

/** The part of `path` below `folder`, or undefined when it is not in there. Both are normalized. */
export function below(path, folder) {
  if (path === folder) return "";
  return isInside(path, folder) ? path.slice(folder.length).replace(/^\//, "") : undefined;
}
