import { normalizeSpeech } from "@fry/live";

/** How alike two things sound. Speech to text gets the sound right and the word wrong: "clothes this tab". */

/** A word as it sounds, roughly: letters that sound the same become one, vowels only count at the start. */
export function soundOf(word: string): string {
  let s = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  s = s.replace(/^kn|^gn/, "n").replace(/^wr/, "r").replace(/^ps/, "s").replace(/^wh/, "w").replace(/mb$/, "m").replace(/tch/g, "C").replace(/ch/g, "C").replace(/sh|tion|sion/g, "S").replace(/th/g, "T").replace(/ph/g, "f").replace(/ght/g, "t").replace(/gh/g, "").replace(/ck/g, "k").replace(/q/g, "k").replace(/x/g, "ks").replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/g(?=[ei])/g, "j").replace(/z/g, "s").replace(/v/g, "f").replace(/d/g, "t").replace(/b/g, "p").replace(/g/g, "k");
  // "Down" and "town", "tab" and "tap": the voice in a consonant is the first thing lost.
  return s.charAt(0).replace(/[aeiou]/, "A") + s.slice(1).replace(/[aeiouyhw]/g, "").replace(/T(?=s)/g, "").replace(/(.)\1+/g, "$1");
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

const near = (a: string, b: string) => (a === b ? 1 : 1 - distance(a, b) / Math.max(a.length, b.length, 1));

/** The same words come again and again: the task list is compared with every sentence. */
const known = new Map<string, { letters: string; sound: string }>();

function parts(text: string): { letters: string; sound: string } {
  let p = known.get(text);
  if (!p) {
    const words = normalizeSpeech(text).split(" ");
    p = { letters: words.join(""), sound: words.map(soundOf).join("") };
    if (known.size > 4000) known.clear();
    known.set(text, p);
  }
  return p;
}

/** 0 to 1: the better of how the two are written and how they sound, with the sound counting most. */
export function alike(a: string, b: string): number {
  const { letters: x, sound: p } = parts(a);
  const { letters: y, sound: q } = parts(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const written = near(x, y);
  // A sound of one letter fits too much.
  const sound = Math.min(p.length, q.length) < 2 ? written : near(p, q);
  return 0.45 * written + 0.55 * sound;
}

/** The one of these that was probably said, when one stands out. */
export function closest(said: string, names: readonly string[], least = 0.74): string | undefined {
  const scored = names.map((name) => ({ name, score: alike(said, name) })).sort((a, b) => b.score - a.score);
  const [first, second] = scored;
  if (!first || first.score < least) return undefined;
  return !second || first.score === 1 || first.score - second.score > 0.05 ? first.name : undefined;
}
