import { ignores } from "./ignore.js";
import { below, isInside, normalizePath } from "./paths.js";

const wordsOf = (text) => [...new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].sort();

/** The files of one workspace and the words in them. See docs/index.md. */
export class FileIndex {
  constructor({ root, ignore = [], platform = process.platform }) {
    this.platform = platform;
    this.root = normalizePath(root, platform);
    this.ignored = ignores(ignore);
    /** path -> { changed, words } */
    this.files = new Map();
  }

  /** Whether a file belongs in the index: it is in the workspace and not ignored. */
  wants(path) {
    const rest = below(normalizePath(path, this.platform), this.root);
    return rest !== undefined && rest !== "" && !this.ignored(rest);
  }

  /** A file is new or was changed at `changed` (ms). News that is older than what is known is left out. */
  update(path, text, changed) {
    if (!this.wants(path)) return false;
    const at = normalizePath(path, this.platform);
    const known = this.files.get(at);
    if (known && known.changed > changed) return false;
    this.files.set(at, { changed, words: wordsOf(text) });
    return true;
  }

  /** A file or a folder is gone. Gives how many files that were. */
  remove(path) {
    const gone = normalizePath(path, this.platform);
    let count = 0;
    for (const at of this.files.keys()) {
      if (!isInside(at, gone)) continue;
      this.files.delete(at);
      count++;
    }
    return count;
  }

  /** A file or a folder has another name now. */
  rename(from, to) {
    const [old, now] = [normalizePath(from, this.platform), normalizePath(to, this.platform)];
    for (const [at, file] of [...this.files]) {
      const rest = below(at, old);
      if (rest === undefined) continue;
      this.files.delete(at);
      const path = rest === "" ? now : `${now}/${rest}`;
      if (this.wants(path)) this.files.set(path, file);
    }
  }

  has(path) {
    return this.files.has(normalizePath(path, this.platform));
  }

  /** The paths of all files, sorted. */
  get paths() {
    return [...this.files.keys()].sort();
  }
}
