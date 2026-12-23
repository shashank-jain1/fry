/** How loud sound is, moment by moment, in each range of pitch. */

export const FRAME_MS = 20;

/** The edges of the ranges sound is compared in, in Hz: two voices are rarely loud in the same ones at once. */
const EDGES = [150, 350, 550, 800, 1150, 1600, 2200, 3000, 4000];
export const BANDS = EDGES.length - 1;

// A moment is { all, bands }: how loud it is in dB, in all ranges together and in each.

/** Takes 16-bit mono sound apart into moments of 20 ms. */
export class Loudness {
  rest = Buffer.alloc(0);
  size;
  points;
  window;

  constructor(rate) {
    this.rate = rate;
    this.size = Math.round((rate * FRAME_MS) / 1000);
    this.points = 2 ** Math.ceil(Math.log2(this.size));
    this.window = Float64Array.from({ length: this.size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / this.size));
  }

  of(pcm) {
    const all = this.rest.length > 0 ? Buffer.concat([this.rest, pcm]) : pcm;
    const out = [];
    let at = 0;
    for (; at + this.size * 2 <= all.length; at += this.size * 2) out.push(this.moment(all, at));
    this.rest = Buffer.from(all.subarray(at));
    return out;
  }

  moment(pcm, at) {
    const re = new Float64Array(this.points);
    const im = new Float64Array(this.points);
    for (let i = 0; i < this.size; i++) re[i] = (pcm.readInt16LE(at + i * 2) / 32768) * this.window[i];
    fft(re, im);
    const power = new Float64Array(BANDS);
    const step = this.rate / this.points;
    let band = 0;
    for (let k = Math.ceil(EDGES[0] / step); k < this.points / 2; k++) {
      while (band < BANDS && k * step >= EDGES[band + 1]) band++;
      if (band === BANDS) break;
      power[band] += re[k] * re[k] + im[k] * im[k];
    }
    // The same number for the same sound, at whatever rate it is.
    const scale = 4 / (this.size * this.size);
    const db = (p) => 10 * Math.log10(Math.max(p * scale, 1e-9));
    return { all: db(power.reduce((a, b) => a + b, 0)), bands: Array.from(power, db) };
  }
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) [re[i], re[j]] = [re[j], re[i]];
  }
  for (let len = 2; len <= n; len <<= 1) {
    const [wr, wi] = [Math.cos((-2 * Math.PI) / len), Math.sin((-2 * Math.PI) / len)];
    for (let i = 0; i < n; i += len) {
      let [cr, ci] = [1, 0];
      for (let k = i; k < i + len / 2; k++) {
        const m = k + len / 2;
        const [xr, xi] = [re[m] * cr - im[m] * ci, re[m] * ci + im[m] * cr];
        re[m] = re[k] - xr;
        im[m] = im[k] - xi;
        re[k] += xr;
        im[k] += xi;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}
