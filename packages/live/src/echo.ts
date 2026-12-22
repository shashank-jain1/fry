/**
 * Hearing the user while Fry speaks. The microphone hears Fry too, so loudness alone says nothing.
 * But Fry knows what it is playing: how loud each moment of it is in each range of pitch, and, after
 * listening for a second, how much of that comes back and how late. What is clearly louder than that
 * is somebody else. With headphones nothing comes back, and any speech counts.
 *
 * It only has to notice the user, not to clean the sound: Fry stops speaking then, and the rest of
 * the sentence is heard without it.
 */

export const FRAME_MS = 20;

/** The edges of the ranges sound is compared in, in Hz: two voices are rarely loud in the same ones at once. */
const EDGES = [150, 350, 550, 800, 1150, 1600, 2200, 3000, 4000];
const BANDS = EDGES.length - 1;
/** How loud one moment is, in dB: in each range, and in all of them together. */
export interface Moment {
  all: number;
  bands: number[];
}

/** Takes 16-bit mono sound apart into moments of 20 ms. */
export class Loudness {
  private rest: Buffer = Buffer.alloc(0);
  private readonly size: number;
  private readonly points: number;
  private readonly window: Float64Array;

  constructor(private readonly rate: number) {
    this.size = Math.round((rate * FRAME_MS) / 1000);
    this.points = 2 ** Math.ceil(Math.log2(this.size));
    this.window = Float64Array.from({ length: this.size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / this.size));
  }

  of(pcm: Buffer): Moment[] {
    const all = this.rest.length > 0 ? Buffer.concat([this.rest, pcm]) : pcm;
    const out: Moment[] = [];
    let at = 0;
    for (; at + this.size * 2 <= all.length; at += this.size * 2) out.push(this.moment(all, at));
    this.rest = Buffer.from(all.subarray(at));
    return out;
  }

  private moment(pcm: Buffer, at: number): Moment {
    const re = new Float64Array(this.points);
    const im = new Float64Array(this.points);
    for (let i = 0; i < this.size; i++) re[i] = (pcm.readInt16LE(at + i * 2) / 32768) * this.window[i]!;
    fft(re, im);
    const power = new Float64Array(BANDS);
    const step = this.rate / this.points;
    let band = 0;
    for (let k = Math.ceil(EDGES[0]! / step); k < this.points / 2; k++) {
      while (band < BANDS && k * step >= EDGES[band + 1]!) band++;
      if (band === BANDS) break;
      power[band]! += re[k]! * re[k]! + im[k]! * im[k]!;
    }
    // The same number for the same sound, at whatever rate it is.
    const scale = 4 / (this.size * this.size);
    const db = (p: number) => 10 * Math.log10(Math.max(p * scale, 1e-9));
    return { all: db(power.reduce((a, b) => a + b, 0)), bands: Array.from(power, db) };
  }
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j]!, re[i]!];
  }
  for (let len = 2; len <= n; len <<= 1) {
    const [wr, wi] = [Math.cos((-2 * Math.PI) / len), Math.sin((-2 * Math.PI) / len)];
    for (let i = 0; i < n; i += len) {
      let [cr, ci] = [1, 0];
      for (let k = i; k < i + len / 2; k++) {
        const m = k + len / 2;
        const [xr, xi] = [re[m]! * cr - im[m]! * ci, re[m]! * ci + im[m]! * cr];
        re[m] = re[k]! - xr;
        im[m] = im[k]! - xi;
        re[k]! += xr;
        im[k]! += xi;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}

/** The longest wait between playing a sound and hearing it that is looked for: Bluetooth speakers are slow. */
const MOST_DELAY = 30;
/** How much louder than Fry's own voice a range must be, and in how many of them. */
const OVER = 6;
const RANGES = 2;
/** Rooms ring on: what was played fades by this much each 20 ms. */
const FADE = 2.2;
/** Of the last fifteen moments (300 ms), this many must be somebody else. */
const LOOK = 15;
const ENOUGH = 6;
/** Below this, a moment of what is played is a pause. */
const PAUSE = -50;
/** Nothing is decided before Fry has listened to itself for this long, the first time. */
const LEARN = 1000 / FRAME_MS;

export class EchoGuard {
  private played: Moment[] = [];
  private heard: Moment[] = [];
  private others: boolean[] = [];
  /** How Fry's voice comes back: how many moments later, and how loud in each range. Kept for the next reply. */
  private path: { delay: number; gains: number[] } | undefined;
  /** What to compare with while that is not known: the loudest Fry has been. */
  private peak = -100;
  private floor = { all: -70, bands: Array.from({ length: BANDS }, () => -78) };
  private known = true;

  /** A new reply begins. `known`: what is played will be told with `plays`. */
  begin(known: boolean): void {
    this.played = [];
    this.heard = [];
    this.others = [];
    this.known = known;
  }

  /** What is being played, in the order it is played. */
  plays(moments: readonly Moment[]): void {
    this.played.push(...moments);
  }

  /** The room, while Fry is silent. */
  room(m: Moment): void {
    const follow = (now: number, level: number) => Math.max(-88, Math.min(-25, level < now ? now + (level - now) * 0.2 : now + Math.min(level - now, 6) * 0.01));
    this.floor.all = follow(this.floor.all, m.all);
    this.floor.bands = this.floor.bands.map((f, b) => follow(f, m.bands[b]!));
  }

  /** One moment from the microphone. True when somebody else is speaking. */
  hears(m: Moment): boolean {
    const i = this.heard.push(m) - 1;
    if (this.known && i % 10 === 9) this.learn();
    let other: boolean;
    if (this.known) other = this.path !== undefined && this.louder(i) >= RANGES;
    else {
      // Without knowing what is played, only what is well over the loudest so far is somebody.
      other = i >= LEARN && m.all > Math.max(this.peak + OVER, this.floor.all + 14);
      if (i < LEARN) this.peak = Math.max(i === 0 ? -100 : this.peak, m.all);
    }
    this.others.push(other);
    if (this.others.length > LOOK) this.others.shift();
    return this.others.filter(Boolean).length >= ENOUGH;
  }

  /** In how many ranges it is louder than Fry's own voice can be at this moment. */
  private louder(i: number): number {
    const { delay, gains } = this.path!;
    let count = 0;
    for (let b = 0; b < BANDS; b++) {
      let most = -100;
      // A little early and late, since the delay is not exact, then fading.
      for (let back = -2; back <= 20; back++) {
        const p = this.played[i - delay - back];
        if (p) most = Math.max(most, p.bands[b]! - Math.max(0, back - 2) * FADE);
      }
      if (this.heard[i]!.bands[b]! > Math.max(most + gains[b]! + OVER, this.floor.bands[b]! + 12)) count++;
    }
    return count;
  }

  /** Find how late and how loud Fry's voice comes back: where the two go up and down together. */
  private learn(): void {
    const to = this.heard.length;
    if (to < LEARN && !this.path) return;
    const from = Math.max(0, to - 150);
    let best: { score: number; delay: number } | undefined;
    for (let delay = 0; delay <= MOST_DELAY; delay++) {
      let score = 0;
      let n = 0;
      for (let b = 0; b < BANDS; b += 2) {
        const xs: number[] = [];
        const ys: number[] = [];
        for (let i = from; i < to; i++) {
          xs.push(Math.max(PAUSE - 20, this.played[i - delay]?.bands[b] ?? -100));
          ys.push(Math.max(this.floor.bands[b]!, this.heard[i]!.bands[b]!));
        }
        score += correlation(xs, ys);
        n++;
      }
      score /= n;
      if (!best || score > best.score) best = { score, delay };
    }
    const { score, delay } = best!;
    if (score < 0.5) {
      // Fry speaks and the microphone hears only the room: headphones.
      const silent = this.heard.slice(from).filter((m) => m.all > this.floor.all + 10).length < 5;
      if (!this.path && silent) this.path = { delay: 0, gains: Array.from({ length: BANDS }, () => -100) };
      return;
    }
    const gains: number[] = [];
    for (let b = 0; b < BANDS; b++) {
      const back: number[] = [];
      for (let i = Math.max(from, delay); i < to; i++) {
        const p = this.played[i - delay];
        if (p && p.bands[b]! > PAUSE - 5) back.push(this.heard[i]!.bands[b]! - p.bands[b]!);
      }
      back.sort((x, y) => x - y);
      // Mostly Fry alone: the middle of it is Fry, even when somebody has begun to speak.
      gains.push(back.length < 10 ? (this.path?.gains[b] ?? 0) : back[Math.floor(back.length * 0.55)]!);
    }
    this.path = { delay, gains };
  }
}

const average = (all: readonly number[]) => all.reduce((a, b) => a + b, 0) / Math.max(1, all.length);

function correlation(xs: readonly number[], ys: readonly number[]): number {
  const [mx, my] = [average(xs), average(ys)];
  let [xy, xx, yy] = [0, 0, 0];
  for (let i = 0; i < xs.length; i++) {
    const [dx, dy] = [xs[i]! - mx, ys[i]! - my];
    xy += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx < 1 || yy < 1 ? 0 : xy / Math.sqrt(xx * yy);
}

/** The words that are Fry's own when it was cut off: what it was saying, heard back. */
export function ownWords(heard: string, saying: string): boolean {
  const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, " ").split(/\s+/).filter(Boolean);
  const mine = new Set(words(saying));
  const said = words(heard);
  return said.length > 0 && said.filter((w) => mine.has(w)).length / said.length > 0.8;
}
