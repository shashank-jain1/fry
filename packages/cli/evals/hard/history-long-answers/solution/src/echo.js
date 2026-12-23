/**
 * Hearing the user while Fry speaks. The microphone hears Fry too, so loudness alone says nothing.
 * But Fry knows what it is playing: how loud each moment of it is in each range of pitch, and, after
 * listening for a second, how much of that comes back and how late. What is clearly louder than that
 * is somebody else. With headphones nothing comes back, and any speech counts.
 *
 * It only has to notice the user, not to clean the sound: Fry stops speaking then, and the rest of
 * the sentence is heard without it.
 */
import { BANDS, FRAME_MS } from "./loudness.js";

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
/** What is looked at to learn: the last three seconds. */
const RECENT = 150;
/** Moments of a reply that are kept, about ten seconds. A long answer is no reason to use more. */
const KEEP = 512;

export class EchoGuard {
  played = [];
  heard = [];
  /** How many moments of this reply were heard, those no longer kept included. */
  count = 0;
  others = [];
  /** How Fry's voice comes back: how many moments later, and how loud in each range. Kept for the next reply. */
  path;
  /** What to compare with while that is not known: the loudest Fry has been. */
  peak = -100;
  floor = { all: -70, bands: Array.from({ length: BANDS }, () => -78) };
  known = true;

  /** A new reply begins. `known`: what is played will be told with `plays`. */
  begin(known) {
    this.played = [];
    this.heard = [];
    this.count = 0;
    this.others = [];
    this.known = known;
  }

  /**
   * What is being played, in the order it is played. It is told as soon as it is known, before it is
   * heard: a voice may hand over the next few words, or half a minute of an answer at once.
   */
  plays(moments) {
    this.played.push(...moments);
  }

  /** How many moments are held in memory. */
  get kept() {
    return this.played.length + this.heard.length;
  }

  /** The room, while Fry is silent. */
  room(m) {
    const follow = (now, level) => Math.max(-88, Math.min(-25, level < now ? now + (level - now) * 0.2 : now + Math.min(level - now, 6) * 0.01));
    this.floor.all = follow(this.floor.all, m.all);
    this.floor.bands = this.floor.bands.map((f, b) => follow(f, m.bands[b]));
  }

  /** One moment from the microphone. True when somebody else is speaking. */
  hears(m) {
    this.heard.push(m);
    const n = this.count++;
    if (this.heard.length > KEEP) {
      // The same moment stays at the same place in both; what is still to be heard is kept.
      this.heard.shift();
      this.played.shift();
    }
    const i = this.heard.length - 1;
    if (this.known && n % 10 === 9) this.learn();
    let other;
    if (this.known) other = this.path !== undefined && this.louder(i) >= RANGES;
    else {
      // Without knowing what is played, only what is well over the loudest so far is somebody.
      other = n >= LEARN && m.all > Math.max(this.peak + OVER, this.floor.all + 14);
      if (n < LEARN) this.peak = Math.max(n === 0 ? -100 : this.peak, m.all);
    }
    this.others.push(other);
    if (this.others.length > LOOK) this.others.shift();
    return this.others.filter(Boolean).length >= ENOUGH;
  }

  /** In how many ranges it is louder than Fry's own voice can be at this moment. */
  louder(i) {
    const { delay, gains } = this.path;
    let count = 0;
    for (let b = 0; b < BANDS; b++) {
      let most = -100;
      // A little early and late, since the delay is not exact, then fading.
      for (let back = -2; back <= 20; back++) {
        const p = this.played[i - delay - back];
        if (p) most = Math.max(most, p.bands[b] - Math.max(0, back - 2) * FADE);
      }
      if (this.heard[i].bands[b] > Math.max(most + gains[b] + OVER, this.floor.bands[b] + 12)) count++;
    }
    return count;
  }

  /** Find how late and how loud Fry's voice comes back: where the two go up and down together. */
  learn() {
    const to = this.heard.length;
    if (to < LEARN && !this.path) return;
    const from = Math.max(0, to - RECENT);
    let best;
    for (let delay = 0; delay <= MOST_DELAY; delay++) {
      let score = 0;
      let n = 0;
      for (let b = 0; b < BANDS; b += 2) {
        const xs = [];
        const ys = [];
        for (let i = from; i < to; i++) {
          xs.push(Math.max(PAUSE - 20, this.played[i - delay]?.bands[b] ?? -100));
          ys.push(Math.max(this.floor.bands[b], this.heard[i].bands[b]));
        }
        score += correlation(xs, ys);
        n++;
      }
      score /= n;
      if (!best || score > best.score) best = { score, delay };
    }
    const { score, delay } = best;
    if (score < 0.5) {
      // Fry speaks and the microphone hears only the room: headphones.
      const silent = this.heard.slice(from).filter((m) => m.all > this.floor.all + 10).length < 5;
      if (!this.path && silent) this.path = { delay: 0, gains: Array.from({ length: BANDS }, () => -100) };
      return;
    }
    const gains = [];
    for (let b = 0; b < BANDS; b++) {
      const back = [];
      for (let i = Math.max(from, delay); i < to; i++) {
        const p = this.played[i - delay];
        if (p && p.bands[b] > PAUSE - 5) back.push(this.heard[i].bands[b] - p.bands[b]);
      }
      back.sort((x, y) => x - y);
      // Mostly Fry alone: the middle of it is Fry, even when somebody has begun to speak.
      gains.push(back.length < 10 ? (this.path?.gains[b] ?? 0) : back[Math.floor(back.length * 0.55)]);
    }
    this.path = { delay, gains };
  }
}

const average = (all) => all.reduce((a, b) => a + b, 0) / Math.max(1, all.length);

function correlation(xs, ys) {
  const [mx, my] = [average(xs), average(ys)];
  let [xy, xx, yy] = [0, 0, 0];
  for (let i = 0; i < xs.length; i++) {
    const [dx, dy] = [xs[i] - mx, ys[i] - my];
    xy += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx < 1 || yy < 1 ? 0 : xy / Math.sqrt(xx * yy);
}
