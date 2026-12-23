// The part of the window the fries are drawn in. On a phone it stays the same
// while the address bar slides away, unlike innerHeight.
export const view = { w: 0, h: 0 };

// What the fries can be. A form is a list of strokes in its own units; each
// stroke becomes a small bundle of fries lying side by side.

const LETTERS = {
  A: [4.4, [[2.1, 0, 0, 7], [2.3, 0, 4.4, 7], [0.9, 4.7, 3.5, 4.6]]],
  K: [3.9, [[0, 0, 0, 7], [3.8, 0, 0.3, 4], [1.3, 3, 3.9, 7]]],
  S: [3.7, [[0.2, 0.1, 3.7, 0], [0, 0.3, 0.1, 3.3], [0.1, 3.5, 3.6, 3.5], [3.7, 3.6, 3.6, 6.8], [0, 7, 3.6, 6.9]]],
  C: [3.6, [[0.3, 0.2, 3.6, 0], [0, 0.4, 0, 6.6], [0.3, 7, 3.6, 6.8]]],
  D: [3.9, [[0, 0, 0, 7], [0, 0, 2.7, 0.4], [2.7, 0.3, 3.9, 2.2], [3.9, 2, 3.8, 5], [3.9, 4.8, 2.6, 6.8], [0, 7, 2.7, 6.6]]],
  E: [3.5, [[0, 0, 0, 7], [0, 0.1, 3.5, 0], [0, 3.5, 2.9, 3.4], [0, 6.9, 3.5, 7]]],
  F: [3.6, [[0, 0, 0, 7], [0, 0.1, 3.7, 0], [0, 3.4, 3, 3.3]]],
  G: [4, [[0.3, 0.2, 3.8, 0], [0, 0.4, 0, 6.6], [0.3, 7, 3.9, 6.8], [3.9, 3.7, 3.9, 7], [2.1, 3.7, 4.1, 3.7]]],
  H: [3.9, [[0, 0, 0, 7], [3.9, 0, 3.9, 7], [0, 3.5, 3.9, 3.4]]],
  I: [0.4, [[0.2, 0, 0.2, 7]]],
  N: [4, [[0, 0, 0, 7], [0.1, 0.2, 3.9, 6.8], [4, 0, 4, 7]]],
  O: [4.1, [[0, 0.5, 0, 6.5], [0.2, 0, 3.9, 0.1], [4.1, 0.5, 4.1, 6.5], [0.2, 7, 3.9, 6.9]]],
  R: [3.9, [[0, 0, 0, 7], [0, 0, 3.3, 0.2], [3.5, 0.2, 3.4, 3.5], [0, 3.7, 3.4, 3.6], [1.5, 3.8, 3.9, 7]]],
  T: [4, [[0, 0, 4, 0], [2, 0, 2, 7]]],
  Y: [4.2, [[0, 0, 2.1, 3.6], [4.2, 0, 2.1, 3.6], [2.1, 3.4, 2.1, 7]]],
};

function word(text) {
  const strokes = [];
  let x = 0;
  for (const ch of text) {
    if (ch === " ") { x += 2; continue; }
    const [w, parts] = LETTERS[ch];
    for (const [a, b, c, d] of parts) strokes.push([x + a, b, x + c, d]);
    x += w + 2.1;
  }
  return { w: x - 2.1, h: 7, strokes, pad: 0.75 };
}

const arc = (cx, cy, r, from, to, n) => {
  const out = [];
  const at = (t) => [cx + r * Math.cos(t), cy + r * Math.sin(t)];
  for (let i = 0; i < n; i++) {
    const p = at(from + ((to - from) * i) / n), q = at(from + ((to - from) * (i + 1)) / n);
    out.push([...p, ...q]);
  }
  return out;
};
const D = Math.PI / 180;

function moon() {
  const outer = arc(3.6, 3.6, 3.4, 48 * D, 318 * D, 10);
  const [ax, ay] = outer[0], [bx, by] = outer[9].slice(2);
  const inner = [];
  const q = (t) => {
    const u = 1 - t;
    return [u * u * ax + 2 * u * t * 0.7 + t * t * bx, u * u * ay + 2 * u * t * 3.4 + t * t * by];
  };
  for (let i = 0; i < 6; i++) inner.push([...q(i / 6), ...q((i + 1) / 6)]);
  const star = (x, y, r) => [0, 60, 120].map((a) => [x - r * Math.cos(a * D), y - r * Math.sin(a * D), x + r * Math.cos(a * D), y + r * Math.sin(a * D), { k: 1, w: 0.26 }]);
  return { w: 9, h: 7.2, strokes: [...outer, ...inner, ...star(6.6, 1.6, 0.9), ...star(8.3, 4.6, 0.6), ...star(6.2, 5.2, 0.45)], weight: 0.62, k: 2 };
}

function sun() {
  const rays = [];
  for (let i = 0; i < 13; i++) {
    const a = 180 * D + (i / 12) * 180 * D, far = i % 2 ? 6.4 : 7.4;
    rays.push([8 + 4 * Math.cos(a), 7.4 + 4 * Math.sin(a), 8 + far * Math.cos(a), 7.4 + far * Math.sin(a), { k: 2, w: 0.75 }]);
  }
  return { w: 16, h: 8, strokes: [...arc(8, 7.4, 2.9, 180 * D, 360 * D, 8).map((s) => [...s, { k: 2, w: 0.7 }]), ...rays, [0, 7.8, 16, 7.8, { k: 2, w: 0.7 }]] };
}

function tallyOrder(n) {
  return [...Array(n).keys()].sort((a, b) => ((a * 7919 + 13) % 31) - ((b * 7919 + 13) % 31));
}

const STATIC = {
  check: { w: 9, h: 7, strokes: [[0.4, 3.9, 3.2, 6.6], [3, 6.7, 8.6, 0.4]], weight: 1.7, k: 5 },
  cross: { w: 7, h: 7, strokes: [[0.5, 0.5, 6.5, 6.5], [6.5, 0.5, 0.5, 6.5]], weight: 1.7, k: 5, red: 1 },
  bang: { w: 3, h: 7.4, strokes: [[1.5, 0, 1.4, 4.9], [1.4, 6.3, 1.45, 7.3]], weight: 1.8, k: 5, red: 0.35 },
  dots: { w: 9, h: 7, strokes: [[1, 3, 1, 4.2], [4.5, 3, 4.5, 4.2], [8, 3, 8, 4.2]], weight: 1.3, k: 4 },
  prompt: { w: 10, h: 7, strokes: [[0.6, 0.6, 4, 3.5], [4, 3.4, 0.6, 6.4], [5.4, 6.5, 9.6, 6.4]], weight: 1.4, k: 4 },
  window: { w: 11, h: 7.6, strokes: [[0, 0, 11, 0], [0, 0, 0, 7.6], [11, 0, 11, 7.6], [0, 7.6, 11, 7.6], [0.2, 1.7, 10.8, 1.7, { k: 1, w: 0.4 }], [2, 3.4, 3.7, 4.6], [3.7, 4.5, 2, 5.8], [4.7, 5.9, 7.4, 5.8]], weight: 0.72, k: 2 },
  phone: { w: 4.6, h: 7.8, strokes: [[0, 0.1, 4.6, 0], [0, 0, 0, 7.8], [4.6, 0, 4.6, 7.8], [0, 7.8, 4.6, 7.7], [1.1, 2.1, 3.4, 2, { k: 1, w: 0.4 }], [1.1, 3.2, 2.7, 3.2, { k: 1, w: 0.4 }], [1.7, 6.6, 2.9, 6.6, { k: 1, w: 0.4 }]], weight: 0.85, k: 3 },
  mail: { w: 10.5, h: 7, strokes: [[0, 0, 10.5, 0], [0, 0, 0, 7], [10.5, 0, 10.5, 7], [0, 7, 10.5, 7], [0.2, 0.3, 5.3, 4.2], [10.3, 0.3, 5.2, 4.2]], weight: 0.85, k: 3 },
  hand: {
    w: 7.6, h: 8.6, weight: 1.02, k: 2,
    strokes: [[1, 1.4, 1.1, 5.4], [2.35, 0.3, 2.35, 5.3], [3.7, 0, 3.65, 5.3], [5, 0.9, 4.9, 5.4], [7.2, 3.6, 5.2, 6.4],
      [0.6, 5.7, 5.5, 5.7], [0.7, 6.6, 5.5, 6.6], [0.9, 7.5, 5.2, 7.5], [1.3, 8.3, 4.8, 8.3]],
  },
  pointer: { w: 6.4, h: 8.6, strokes: [[0.4, 0.2, 0.4, 6.9], [0.4, 0.2, 5.6, 4.9], [5.6, 5, 3.1, 5.2], [0.4, 6.9, 2.1, 5.4], [2.3, 5.4, 3.7, 8.4]], weight: 0.95, k: 3 },
  branch: {
    w: 15, h: 7, weight: 0.8, k: 3,
    strokes: [[0, 3.5, 4, 3.5], [4, 3.5, 5.6, 0.7], [4, 3.5, 5.6, 6.3], [5.5, 0.6, 9.5, 0.6], [5.5, 6.4, 9.5, 6.4], [4, 3.5, 11, 3.5], [9.4, 0.7, 11, 3.5], [9.4, 6.3, 11, 3.5], [11, 3.5, 15, 3.5]],
  },
  house: { w: 9, h: 8, strokes: [[0, 3.8, 4.5, 0], [9, 3.8, 4.5, 0], [1, 3.4, 1, 8], [8, 3.4, 8, 8], [1, 8, 8, 8], [3.6, 5, 3.6, 7.8], [5.4, 5, 5.4, 7.8], [3.6, 5, 5.4, 5]], weight: 0.8, k: 2 },
  eye: { w: 12, h: 7, strokes: [...arc(6, 8.6, 7.7, 218 * D, 322 * D, 6), ...arc(6, -1.6, 7.7, 38 * D, 142 * D, 6), ...arc(6, 3.5, 1.5, 0, 360 * D, 6)], weight: 0.62, k: 2 },
  plug: {
    w: 15, h: 7.4, weight: 0.8, k: 3,
    strokes: [[0, 3.7, 4.2, 3.7], [4.3, 1.2, 4.3, 6.2], [4.3, 1.1, 7.6, 0.9], [4.3, 6.3, 7.6, 6.5], [7.7, 0.7, 7.7, 6.7], [7.9, 2.4, 10, 2.4, { k: 2, w: 0.6 }], [7.9, 5, 10, 5, { k: 2, w: 0.6 }],
      [11.6, 0.7, 11.6, 6.7], [11.7, 0.9, 15, 0.9], [11.7, 6.5, 15, 6.5], [14.9, 0.9, 14.9, 6.5]],
  },
  flat: { w: 14, h: 6, strokes: [[0, 3, 4.8, 3], [4.6, 3, 9.4, 3], [9.2, 3, 14, 3]], weight: 0.7, k: 2 },
  moon: moon(),
  sun: sun(),
  FRY: word("FRY"), HEY: word("HEY"), CODE: word("CODE"), NIGHT: word("NIGHT"), GO: word("GO"), GONE: word("GONE"), ASK: word("ASK"),
};

// A steady random number for each fry, so a form always looks the same.
export const rnd = (i, s = 0) => {
  const v = Math.sin(i * 127.1 + s * 311.7) * 43758.5453;
  return v - Math.floor(v);
};

const cache = new Map();
/** A still form as fries in units: x, y (middle), a (angle), l, w, red. */
function still(name) {
  let made = cache.get(name);
  if (made) return made;
  const f = STATIC[name] ?? STATIC.FRY;
  const k0 = f.k ?? Math.max(1, Math.min(3, Math.floor(60 / f.strokes.length)));
  const out = [];
  f.strokes.forEach(([x1, y1, x2, y2, o = {}], s) => {
    const k = o.k ?? k0, weight = o.w ?? f.weight ?? 1.5;
    const a = Math.atan2(y2 - y1, x2 - x1), len = Math.hypot(x2 - x1, y2 - y1), pitch = weight / k;
    for (let i = 0; i < k; i++) {
      const id = s * 7 + i, off = (i - (k - 1) / 2) * pitch;
      const grow = pitch * 0.5 + (rnd(id, 1) - 0.35) * Math.min(0.55, len * 0.14);
      const slide = (rnd(id, 2) - 0.5) * Math.min(0.5, len * 0.12);
      out.push({
        x: (x1 + x2) / 2 - Math.sin(a) * off + Math.cos(a) * slide,
        y: (y1 + y2) / 2 + Math.cos(a) * off + Math.sin(a) * slide,
        a: a + (rnd(id, 3) - 0.5) * 0.07, l: len + grow, w: pitch * 1.02, red: f.red ?? 0,
      });
    }
  });
  made = { w: f.w, h: f.h, pad: f.pad ?? 0.6, fries: out };
  cache.set(name, made);
  return made;
}

function place(form, box, align) {
  const s = Math.min(box.width / (form.w + form.pad * 2), box.height / (form.h + form.pad * 2));
  const left = align === "left" ? box.left + form.pad * s : box.left + (box.width - form.w * s) / 2;
  const top = box.top + (box.height - form.h * s) / 2;
  return form.fries.map((f) => ({ x: left + f.x * s, y: top + f.y * s, a: f.a, l: f.l * s, w: f.w * s, red: f.red }));
}

// Forms that move by themselves. They get the box, the time and what the page set.
const LIVE = {
  clock(box, t, p) {
    const r = Math.min(box.width, box.height) * 0.46, cx = box.left + box.width / 2, cy = box.top + box.height / 2, out = [];
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * Math.PI * 2 - Math.PI / 2, big = i % 2 === 0, l = r * (big ? 0.27 : 0.15);
      out.push({ x: cx + Math.cos(a) * (r - l / 2), y: cy + Math.sin(a) * (r - l / 2), a, l, w: r * (big ? 0.085 : 0.055), red: 0 });
    }
    const h = p.hours ?? 10 + (t / 6) % 12;
    for (const [turn, l, w, k] of [[h / 12, 0.42, 0.075, 3], [h % 1, 0.6, 0.06, 2]]) {
      const a = turn * Math.PI * 2 - Math.PI / 2;
      for (let i = 0; i < k; i++) {
        const off = (i - (k - 1) / 2) * r * w;
        out.push({ x: cx + Math.cos(a) * r * l * 0.42 - Math.sin(a) * off, y: cy + Math.sin(a) * r * l * 0.42 + Math.cos(a) * off, a, l: r * l * (1 + rnd(i, 4) * 0.1), w: r * w * 0.9, red: 0 });
      }
    }
    return out;
  },
  wave(box, t, p) {
    const n = 24, pitch = box.width / n, level = p.level ?? 1, cy = box.top + box.height / 2;
    return Array.from({ length: n }, (_, i) => {
      const swell = Math.sin((i / (n - 1)) * Math.PI);
      const v = Math.abs(Math.sin(t * 3.1 + i * 0.55) * 0.6 + Math.sin(t * 5.3 - i * 0.9) * 0.4);
      return { x: box.left + (i + 0.5) * pitch, y: cy, a: Math.PI / 2 + (rnd(i, 5) - 0.5) * 0.08, l: pitch * 0.9 + swell * (0.16 + v) * level * box.height * 0.78, w: pitch * 0.52, red: 0 };
    });
  },
  // Round the edge of the window, as the light does round your screen.
  frame(box, t, p) {
    const slim = view.w < 700, inset = slim ? 7 : 15, W = innerWidth - inset * 2, H = innerHeight - inset * 2, n = 60, round = 2 * (W + H);
    return Array.from({ length: n }, (_, i) => {
      let s = (((i / n + t * (p.speed ?? 0.035)) % 1) * round), x, y, a;
      if (s < W) { x = s; y = 0; a = 0; } else if ((s -= W) < H) { x = W; y = s; a = Math.PI / 2; } else if ((s -= H) < W) { x = W - s; y = H; a = 0; } else { x = 0; y = H - (s - W); a = Math.PI / 2; }
      return { x: x + inset, y: y + inset, a: a + (rnd(i, 6) - 0.5) * 0.1, l: (round / n) * (0.72 + rnd(i, 7) * 0.25), w: slim ? 7 : 12, red: 0 };
    });
  },
  // One fry for each try: those that worked stand, the others have fallen over.
  tally(box, t, p) {
    const n = p.total ?? 27, good = p.solved ?? 19, order = tallyOrder(n), pitch = box.width / (n + 1), floor = box.top + box.height * 0.86;
    const tall = Math.min(box.height * 0.72, pitch * 7);
    return Array.from({ length: n }, (_, i) => {
      const stands = order.indexOf(i) < good, x = box.left + (i + 1) * pitch, l = tall * (0.86 + rnd(i, 8) * 0.2);
      return stands
        ? { x, y: floor - l / 2, a: -Math.PI / 2 + (rnd(i, 9) - 0.5) * 0.1, l, w: pitch * 0.6, red: 0 }
        : { x: Math.min(box.left + box.width - l * 0.45, Math.max(box.left + l * 0.45, x)), y: floor + pitch * (0.4 + rnd(i, 10) * 0.9), a: -Math.PI + (rnd(i, 11) - 0.5) * 0.34, l: l * 0.9, w: pitch * 0.6, red: 1 };
    });
  },
  // Standing in the box at the end.
  carton(box) {
    const n = 26, cx = box.left + box.width / 2, w = Math.min(box.width * 0.6, box.height * 0.62);
    return Array.from({ length: n }, (_, i) => {
      const u = (i % 13) / 12 - 0.5, back = i < 13, l = box.height * (0.56 + rnd(i, 12) * 0.16 + (back ? 0.12 : 0) - Math.abs(u) * 0.14), a = -Math.PI / 2 + u * 0.55 + (rnd(i, 13) - 0.5) * 0.12;
      const fx = cx + u * w * 0.48, fy = box.top + box.height * 0.88;
      return { x: fx + (Math.cos(a) * l) / 2, y: fy + (Math.sin(a) * l) / 2, a, l, w: w * 0.085, red: 0 };
    });
  },
  // Giant fries over the whole window, while the page behind them changes.
  cover() {
    const n = view.w < 700 ? 8 : 15, cw = view.w / n;
    return Array.from({ length: n }, (_, i) => ({ x: (i + 0.5) * cw, y: view.h / 2, a: -Math.PI / 2 + (rnd(i, 14) - 0.5) * 0.02, l: view.h * 1.25, w: cw * 1.34, red: 0 }));
  },
};

export const isLive = (name) => name in LIVE && !["carton", "tally", "cover"].includes(name);
export const targets = (name, box, t, p = {}, align) => (LIVE[name] ? LIVE[name](box, t, p) : place(still(name), box, align));
