import { readFile, writeFile } from "node:fs/promises";
import { joinLines, splitLines } from "./lines.js";
import { patch } from "./patch.js";

const endOf = (line) => (line?.endsWith("\r") ? "\r" : "");

/** A file that is being changed. Lines are counted from 1. */
export class Document {
  constructor(name, text) {
    this.name = name;
    this.original = text;
    this.lines = splitLines(text);
    this.ended = text === "" || text.endsWith("\n");
  }

  static async open(path, name = path) {
    return new Document(name, await readFile(path, "utf8"));
  }

  get text() {
    return joinLines(this.lines, this.ended);
  }

  get changed() {
    return this.text !== this.original;
  }

  replace(n, line) {
    this.check(n);
    this.lines[n - 1] = line + endOf(this.lines[n - 1]);
  }

  /** Add a line after line `n`, or before the first with 0. */
  insert(n, line) {
    if (n !== 0) this.check(n);
    this.lines.splice(n, 0, line + endOf(this.lines[n === 0 ? 0 : n - 1]));
  }

  remove(n) {
    this.check(n);
    this.lines.splice(n - 1, 1);
  }

  check(n) {
    if (!Number.isInteger(n) || n < 1 || n > this.lines.length) throw new RangeError(`${this.name} has no line ${n}`);
  }

  /** What was changed since the file was opened, as a patch. */
  patch() {
    return patch(this.name, this.original, this.text);
  }

  async save(path = this.name) {
    await writeFile(path, this.text);
    this.original = this.text;
  }
}
