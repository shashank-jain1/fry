import assert from "node:assert/strict";
import { test } from "node:test";
import { EchoGuard } from "../src/echo.js";
import { BANDS, Loudness } from "../src/loudness.js";

const RATE = 16_000;

/** A tone that swells and fades, as 16-bit sound: `hz` changes with every syllable. */
function tones(seconds, from, loud) {
  const pcm = Buffer.alloc(seconds * RATE * 2);
  for (let i = 0; i < seconds * RATE; i++) {
    const syllable = Math.floor(i / 2400);
    const hz = from + ((syllable * 7919) % 11) * 160;
    const swell = syllable % 5 === 4 ? 0 : Math.sin((Math.PI * (i % 2400)) / 2400);
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * swell * loud * 32767), i * 2);
  }
  return new Loudness(RATE).of(pcm);
}
const silence = { all: -80, bands: Array.from({ length: BANDS }, () => -88) };
const lower = (m, db) => ({ all: m.all - db, bands: m.bands.map((b) => Math.max(-88, b - db)) });
const louder = (a, b) => ({ all: Math.max(a.all, b.all), bands: a.bands.map((x, i) => Math.max(x, b.bands[i])) });

function guard() {
  const g = new EchoGuard();
  for (let i = 0; i < 50; i++) g.room(silence);
  g.begin(true);
  return g;
}

test("a tone is loud in its own range", () => {
  const [, m] = tones(1, 200, 0.5);
  assert.equal(m.bands.indexOf(Math.max(...m.bands)), 0);
});

test("Fry's own voice, coming back late and softer, is not somebody", () => {
  const g = guard();
  const fry = tones(6, 200, 0.6);
  g.plays(fry);
  fry.forEach((_, i) => assert.equal(g.hears(i < 6 ? silence : lower(fry[i - 6], 12)), false, `moment ${i}`));
});

test("somebody speaking over Fry is noticed", () => {
  const g = guard();
  const fry = tones(6, 200, 0.4);
  const user = tones(6, 900, 0.8);
  g.plays(fry);
  const heard = fry.map((_, i) => {
    const echo = i < 6 ? silence : lower(fry[i - 6], 20);
    return g.hears(i < 200 ? echo : louder(echo, user[i]));
  });
  assert.equal(heard.indexOf(true) >= 200, true);
  assert.equal(heard.indexOf(true) < 250, true);
});

test("with headphones nothing comes back", () => {
  const g = guard();
  const fry = tones(6, 200, 0.6);
  g.plays(fry);
  for (let i = 0; i < 200; i++) assert.equal(g.hears(silence), false);
  const user = tones(1, 500, 0.5);
  assert.equal(user.map((m) => g.hears(m)).includes(true), true);
});

test("what is kept does not grow with the answer", () => {
  const g = guard();
  const fry = tones(2, 200, 0.6);
  for (let s = 0; s < 120; s++) {
    g.plays(fry.slice(0, 50));
    for (let i = 0; i < 50; i++) g.hears(lower(fry[i], 12));
  }
  assert.equal(g.kept <= 1200, true, `${g.kept} moments`);
});
