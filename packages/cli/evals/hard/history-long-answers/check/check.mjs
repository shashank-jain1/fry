import { EchoGuard } from "../src/echo.js";
import { BANDS } from "../src/loudness.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const SECOND = 50;

function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const total = (bands) => 10 * Math.log10(bands.reduce((s, b) => s + 10 ** (b / 10), 0));
const moment = (bands) => ({ all: total(bands), bands });

/** Something like speech: syllables of 80 to 240 ms, each loud in its own ranges, with pauses between words. */
function speech(length, seed, loud) {
  const next = random(seed);
  const out = [];
  while (out.length < length) {
    const n = 4 + Math.floor(next() * 9);
    const quiet = next() < 0.22;
    const shape = Array.from({ length: BANDS }, () => (quiet ? -90 : loud - next() * 26));
    for (let k = 0; k < n && out.length < length; k++) {
      const swell = quiet ? 0 : -8 * Math.abs((k + 0.5) / n - 0.5) * 2;
      out.push(moment(shape.map((b) => b + swell)));
    }
  }
  return out;
}

const add = (...levels) => 10 * Math.log10(levels.reduce((s, b) => s + 10 ** (b / 10), 0));

/**
 * One answer of `seconds`: Fry's voice comes back `delay` moments late, `gain(i)` dB louder or softer.
 * The user speaks during [from, to) seconds, if given. `ahead` is how much is told before it is heard.
 * Returns the moments at which the guard said that somebody else speaks, and the most it kept beyond
 * what was still to be heard.
 */
function answer(guard, { seconds, seed, delay = 7, gain = () => -14, user, ahead = SECOND, piece = 25 }) {
  const length = seconds * SECOND;
  const fry = speech(length, seed, -18);
  const other = speech(length, seed + 1000, -14);
  const noise = random(seed + 2000);
  const heardAt = [];
  let told = 0;
  let most = 0;
  guard.begin(true);
  for (let i = 0; i < length; i++) {
    while (told < length && told < i + ahead) {
      guard.plays(fry.slice(told, told + piece));
      told = Math.min(length, told + piece);
    }
    const speaking = user && i >= user[0] * SECOND && i < user[1] * SECOND;
    const bands = Array.from({ length: BANDS }, (_, b) =>
      add(-80 + noise() * 3, i >= delay ? fry[i - delay].bands[b] + gain(i) + noise() * 2 - 1 : -100, speaking ? other[i].bands[b] : -100),
    );
    if (guard.hears(moment(bands))) heardAt.push(i);
    most = Math.max(most, guard.kept - (told - i));
  }
  return { heardAt, most };
}
function room(guard) {
  const noise = random(5);
  for (let i = 0; i < 100; i++) guard.room(moment(Array.from({ length: BANDS }, () => -80 + noise() * 3)));
}
const seconds = (i) => (i / SECOND).toFixed(1);

function expect(why, options, { quiet = [[0, options.seconds]], hears } = {}) {
  const guard = new EchoGuard();
  room(guard);
  const { heardAt, most } = answer(guard, options);
  for (const [from, to] of quiet) {
    const wrong = heardAt.find((i) => i >= from * SECOND && i < to * SECOND);
    if (wrong !== undefined) fail(`${why}: Fry stops itself after ${seconds(wrong)} seconds although nobody speaks`);
  }
  if (hears) {
    const at = heardAt.find((i) => i >= hears * SECOND && i < (hears + 1.5) * SECOND);
    if (at === undefined) fail(`${why}: the user speaks after ${hears} seconds and is not noticed`);
  }
  if (most > 1500) fail(`${why}: ${most} moments are kept besides those still to be heard`);
  return guard;
}

for (const seed of [11, 12]) {
  for (const [name, how] of [
    ["told as it goes", {}],
    ["told two seconds ahead", { ahead: 2 * SECOND, piece: 100 }],
    ["told half a minute at a time", { ahead: 1, piece: 30 * SECOND }],
    ["told all at once", { ahead: 1, piece: 70 * SECOND, delay: 21 }],
  ]) {
    expect(`an answer of a minute, ${name}`, { seconds: 60, seed, ...how });
    for (const at of seed === 11 ? [6, 33] : [14, 52]) expect(`an answer of a minute, ${name}`, { seconds: 60, seed, ...how, user: [at, at + 2] }, { quiet: [[0, at]], hears: at });
  }
  // The volume goes up after 25 seconds: Fry may be mistaken for a moment, then knows its voice again.
  const louder = { seconds: 60, seed, gain: (i) => (i < 25 * SECOND ? -20 : -6) };
  expect("the volume is turned up in a long answer", louder, { quiet: [[0, 25], [29, 60]] });
  expect("the volume is turned up in a long answer", { ...louder, user: [45, 47] }, { quiet: [[0, 25], [29, 45]], hears: 45 });
  // And down: somebody speaking softly must then be noticed, which only works when the new volume is known.
  const softer = { seconds: 60, seed, gain: (i) => (i < 25 * SECOND ? 2 : -26) };
  expect("the volume is turned down in a long answer", { ...softer, user: [40, 42] }, { quiet: [[0, 40]], hears: 40 });
}

// The next answer, after a long one that was told further than it was heard.
const guard = expect("a long answer", { seconds: 40, seed: 21 });
guard.plays(speech(500, 3, -18));
const next = answer(guard, { seconds: 30, seed: 22, user: [20, 22] });
if (next.heardAt.some((i) => i < 20 * SECOND)) fail("in the answer after a long one Fry stops itself");
if (!next.heardAt.some((i) => i >= 20 * SECOND && i < 21.5 * SECOND)) fail("in the answer after a long one the user is not noticed");
