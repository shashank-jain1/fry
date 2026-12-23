import { ignores } from "./ignore.js";
import { below, isInside, normalizePath, pathKey } from "./paths.js";

const wordsOf = (text) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].sort();

/** The files of one workspace and the words in them. See docs/index.md. */
export class FileIndex {
  constructor({ root, ignore = [], platform = process.platform }) {
    this.platform = platform;
    this.root = normalizePath(root, platform);
    this.ignored = ignores(ignore);
    /** pathKey -> { path, changed, words }: `path` is the one to show */
    this.files = new Map();
  }

  /** Whether a file belongs in the index: it is in the workspace and not ignored. */
  wants(path) {
    const rest = below(normalizePath(path, this.platform), this.root, this.platform);
    return rest !== undefined && rest !== "" && !this.ignored(rest);
  }

  /** A file is new or was changed at `changed` (ms). News that is older than what is known is left out. */
  update(path, text, changed) {
    if (!this.wants(path)) return false;
    return this.set(path, { changed, words: wordsOf(text) });
  }

  /** Take over what is known of a file, unless something newer is known already. */
  set(path, { changed, words }) {
    const known = this.get(path);
    if (known && known.changed > changed) return false;
    this.files.set(pathKey(path, this.platform), { path: normalizePath(path, this.platform), changed, words });
    return true;
  }

  get(path) {
    return this.files.get(pathKey(path, this.platform));
  }

  /** A file or a folder is gone. Gives how many files that were. */
  remove(path) {
    const gone = normalizePath(path, this.platform);
    let count = 0;
    for (const [key, { path: at }] of this.files) {
      if (!isInside(at, gone, this.platform)) continue;
      this.files.delete(key);
      count++;
    }
    return count;
  }

  /** A file or a folder has another name now. */
  rename(from, to) {
    const [old, now] = [normalizePath(from, this.platform), normalizePath(to, this.platform)];
    for (const [key, file] of [...this.files]) {
      const rest = below(file.path, old, this.platform);
      if (rest === undefined) continue;
      this.files.delete(key);
      const path = rest === "" ? now : `${now}/${rest}`;
      if (this.wants(path)) this.files.set(pathKey(path, this.platform), { ...file, path });
    }
  }

  has(path) {
    return this.files.has(pathKey(path, this.platform));
  }

  /** The paths of all files, sorted. */
  get paths() {
    return [...this.files.values()].map((f) => f.path).sort();
  }
}
