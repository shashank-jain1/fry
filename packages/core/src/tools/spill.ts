import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Keeps oversized tool output out of the context. The model gets the head and the tail
 * plus a path to the full text, which it can read or search if it needs more.
 */
export class Spill {
  constructor(private readonly dir: string) {}

  /** Cut `text` to about `limit` characters, keeping head and tail; save the whole text if cut. */
  fit(text: string, limit: number, name: string): { text: string; path?: string; cut: boolean } {
    if (text.length <= limit) return { text, cut: false };
    const path = this.save(text, name);
    const head = text.slice(0, Math.floor(limit * 0.6));
    const tail = text.slice(text.length - Math.floor(limit * 0.3));
    const omitted = text.length - head.length - tail.length;
    const lines = countLines(text.slice(head.length, text.length - tail.length));
    return {
      text: `${head}\n\n[… ${omitted} characters (${lines} lines) omitted. Full output: ${path} — read or grep it for the rest.]\n\n${tail}`,
      path,
      cut: true,
    };
  }

  save(text: string, name: string): string {
    mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, `${name.replace(/[^\w.-]/g, "_")}.txt`);
    writeFileSync(path, text);
    return path;
  }
}

function countLines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}
