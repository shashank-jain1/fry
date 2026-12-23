// About sixty fries that fly from one form to the next. One canvas, no library.
import { isLive, rnd, targets, view } from "./forms.js";

const N = 60;
const INK = "#1a2391", FRONT = [255, 200, 69], SIDE = [240, 160, 34], END = [255, 228, 150];
const RED = [232, 64, 42], REDSIDE = [186, 40, 26];
const mix = (a, b, t) => `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join()})`;
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Fries {
  constructor(canvas, { still = false } = {}) {
    this.canvas = canvas;
    this.c = canvas.getContext("2d");
    this.still = still;
    // Under a finger the page moves before any script runs, so the canvas has to move with it.
    this.glued = matchMedia("(pointer: coarse)").matches;
    this.pad = this.glued ? 120 : 0;   // drawn beyond the window, for a fast flick
    canvas.classList.toggle("glued", this.glued);
    this.scroll = scrollY;
    this.stage = null;      // the element the form is drawn in
    this.name = "";
    this.over = null;       // a form for the whole window, above any stage
    this.params = {};
    this.pointer = { x: -999, y: -999, v: 0 };
    this.fries = Array.from({ length: N }, (_, i) => ({
      x: innerWidth * rnd(i, 20), y: -80 - innerHeight * 0.9 * rnd(i, 21), a: (rnd(i, 22) - 0.5) * 3, l: 90, w: 13, red: 0,
      vx: 0, vy: 0, va: 0, k: 70 + rnd(i, 23) * 60, to: i,
      // Three drawings of the same fry: switching between them makes the line live.
      pen: [0, 1, 2].map((v) => Array.from({ length: 12 }, (_, j) => rnd(i * 13 + j, 30 + v) - 0.5)),
    }));
    this.boil = 0;
    this.resize();
    addEventListener("resize", () => this.resize());
    addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      this.pointer.v = Math.min(60, Math.hypot(e.clientX - this.pointer.x, e.clientY - this.pointer.y));
      this.pointer.x = e.clientX; this.pointer.y = e.clientY;
    }, { passive: true });
    // A mouse button pokes at once. A finger may be about to scroll: only a tap pokes.
    let tap = null;
    addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") this.poke(e.clientX, e.clientY);
      else tap = e.isPrimary ? { x: e.clientX, y: e.clientY, at: e.timeStamp } : null;
    }, { passive: true });
    addEventListener("pointercancel", () => { tap = null; });
    addEventListener("pointerup", (e) => {
      if (tap && e.timeStamp - tap.at < 400 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 12) this.poke(e.clientX, e.clientY);
      tap = null;
    }, { passive: true });
    let last = 0;
    const loop = (now) => {
      requestAnimationFrame(loop);
      const dt = Math.min(0.25, (now - last) / 1000 || 0.016);
      last = now;
      this.frame(now / 1000, dt);
    };
    requestAnimationFrame(loop);
  }

  resize() {
    const d = Math.min(2, devicePixelRatio || 1), w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    // The address bar came or went: the canvas is as tall as before, so leave the drawing alone.
    if (w === view.w && h === view.h + this.pad * 2 && d === this.dots) return;
    view.w = w; view.h = h - this.pad * 2; this.dots = d;
    this.canvas.width = Math.round(w * d); this.canvas.height = Math.round(h * d);
    this.c.setTransform(d, 0, 0, d, 0, this.pad * d);
    this.dirty = true;
  }

  /** Which form, and in which element. */
  show(stage, name) {
    if (stage === this.stage && name === this.name) return;
    if (stage !== this.stage) this.box = null;
    this.stage = stage; this.name = name;
    this.pair = true; this.dirty = true;
  }
  /** A form over the whole window, such as the running edge; null ends it. */
  whole(name) { this.over = name; this.pair = true; this.dirty = true; }

  poke(x, y) {
    if (this.still) return;
    for (const f of this.fries) {
      const dx = f.x - x, dy = f.y - y, d = Math.hypot(dx, dy) + 1;
      if (d > 230) continue;
      const push = (1 - d / 230) * 1500;
      f.vx += (dx / d) * push; f.vy += (dy / d) * push - 220; f.va += (rnd(f.k, x) - 0.5) * 22;
    }
  }

  /** Grow over the window, run `swap`, then shrink into the new page's form. */
  async cover(swap) {
    if (this.still) { await swap(); return; }
    const goal = targets("cover", null, 0), n = goal.length;
    const from = this.fries.map((f) => ({ ...f }));
    const order = [...this.fries.keys()].sort((a, b) => from[a].x - from[b].x);
    order.forEach((i, at) => { this.fries[i].to = Math.min(n - 1, Math.floor((at / N) * n)); });
    this.glue(null);
    this.canvas.parentElement.classList.add("on-top");
    const start = performance.now();
    await new Promise((done) => {
      this.tween = (now) => {
        let left = false;
        this.fries.forEach((f, i) => {
          const g = goal[f.to], s = from[i], t = Math.min(1, Math.max(0, (now - start - f.to * 11 - rnd(i, 40) * 60) / 460)), e = ease(t);
          if (t < 1) left = true;
          for (const k of ["x", "y", "l", "w"]) f[k] = s[k] + (g[k] - s[k]) * e;
          f.a = s.a + near(g.a, s.a) * e; f.red = s.red * (1 - e);
          f.vx = f.vy = f.va = 0;
        });
        if (!left) { this.tween = () => {}; done(); }
      };
      // A window in the background draws no frames: never wait for ever.
      setTimeout(done, 1200);
    });
    await swap();
    this.tween = null; this.pair = true;
    setTimeout(() => this.canvas.parentElement.classList.remove("on-top"), 420);
  }

  /** With a finger: fries keep their place on the page while it scrolls, and only fly to change form. */
  glue(box) {
    const by = scrollY - this.scroll, was = this.box;
    this.scroll = scrollY;
    this.box = box;
    if (!this.glued) return;
    let flows = this.flows;
    if (!box) flows = false;
    else if (was) {
      const dx = box.left - was.left, dy = box.top - was.top;
      if (dx || dy) for (const f of this.fries) { f.x += dx; f.y += dy; }
      if (Math.abs(by) > 0.5) flows = Math.abs(dy) > 0.5;   // a pinned stage stays while the page moves
    } else { flows ??= true; if (flows && by) for (const f of this.fries) f.y -= by; }
    if (flows !== this.flows) { this.flows = flows; this.canvas.classList.toggle("flows", flows); this.dirty = true; }
    const top = flows ? scrollY : 0;
    if (top !== this.top) { this.top = top; this.canvas.style.transform = top ? `translateY(${top}px)` : ""; this.dirty = true; }
  }

  aim(t) {
    const name = this.over ?? this.name;
    if (!name || (!this.over && !this.stage?.isConnected)) return null;
    const box = this.over ? null : this.stage.getBoundingClientRect();
    this.glue(box);
    const goal = targets(name, box, t, this.params, this.stage?.dataset.align);
    if (this.pair) {
      this.pair = false;
      // Each fry takes the nearest free place; when all are taken they double up.
      const free = [];
      for (let i = 0; i < N; i++) free.push(i % goal.length);
      for (const f of this.fries) {
        let best = 0, least = Infinity;
        for (let j = 0; j < free.length; j++) {
          const g = goal[free[j]], d = (g.x - f.x) ** 2 + (g.y - f.y) ** 2;
          if (d < least) { least = d; best = j; }
        }
        f.to = free.splice(best, 1)[0];
      }
    }
    return goal;
  }

  frame(now, dt) {
    if (document.hidden) return;
    const tick = Math.floor(now * 6), boiled = !this.still && tick !== this.boil;
    this.boil = tick;
    if (this.tween) { this.tween(performance.now()); this.draw(); return; }
    const goal = this.aim(now);
    if (!goal) { this.c.clearRect(0, -this.pad, view.w, view.h + this.pad * 2); return; }
    let moving = this.dirty || (isLive(this.over ?? this.name) && !this.still);
    this.dirty = false;
    const p = this.pointer;
    for (const f of this.fries) {
      const g = goal[f.to];
      if (this.still) {
        if (f.x !== g.x || f.y !== g.y || f.a !== g.a || f.l !== g.l) moving = true;
        Object.assign(f, { x: g.x, y: g.y, a: g.a, l: g.l, w: g.w, red: g.red });
        continue;
      }
      if (p.v > 0.5) {
        // Brushing past a fry with the pointer knocks it a little.
        const ux = Math.cos(f.a), uy = Math.sin(f.a), along = Math.max(-f.l / 2, Math.min(f.l / 2, (p.x - f.x) * ux + (p.y - f.y) * uy));
        const dx = f.x + ux * along - p.x, dy = f.y + uy * along - p.y, d = Math.hypot(dx, dy) + 0.1;
        if (d < 70) {
          const push = (1 - d / 70) * p.v * 13;
          f.vx += (dx / d) * push; f.vy += (dy / d) * push;
          f.va += ((ux * dy - uy * dx) / d) * (along / (f.l || 1)) * push * 0.03;
        }
      }
      const drag = 2 * Math.sqrt(f.k) * 0.62, turns = Math.ceil(dt / 0.017), h = dt / turns;
      for (let n = 0; n < turns; n++) {
        f.vx += ((g.x - f.x) * f.k - f.vx * drag) * h; f.vy += ((g.y - f.y) * f.k - f.vy * drag) * h;
        f.va += (near(g.a, f.a) * f.k - f.va * drag) * h;
        f.x += f.vx * h; f.y += f.vy * h; f.a += f.va * h;
      }
      const soft = 1 - Math.exp(-dt * 9);
      f.l += (g.l - f.l) * soft; f.w += (g.w - f.w) * soft; f.red += (g.red - f.red) * soft;
      if (Math.abs(f.vx) + Math.abs(f.vy) + Math.abs(f.va) * 40 + Math.abs(g.l - f.l) > 1.2) moving = true;
    }
    p.v *= 0.8;
    if (moving || boiled) this.draw();
  }

  draw() {
    const c = this.c, pad = this.pad;
    c.clearRect(0, -pad, view.w, view.h + pad * 2);
    c.lineJoin = "round";
    for (let i = 0; i < N; i++) {
      const f = this.fries[i], reach = f.l / 2 + f.w;
      if (f.x < -reach || f.y < -reach - pad || f.x > view.w + reach || f.y > view.h + reach + pad) continue;
      this.fry(c, f, f.pen[this.still ? 0 : (this.boil + i) % 3]);
    }
  }

  fry(c, f, p) {
    const L = f.l / 2, w = f.w * 0.78, H = f.w / 2, d = f.w - w, s = Math.min(3.4, Math.max(0.8, f.w * 0.1));
    c.save();
    c.translate(f.x, f.y); c.rotate(f.a);
    c.lineWidth = Math.min(3.2, Math.max(1.1, f.w * 0.085));
    c.strokeStyle = INK;
    const top = -H, low = top + w, e = d * 0.9;
    // the long side in the shade
    c.beginPath();
    c.moveTo(-L + p[0] * s, low); c.quadraticCurveTo(0, low + p[8] * Math.min(f.l * 0.017, 4), L - e, low);
    c.lineTo(L + p[3] * s * 0.4, low + d); c.lineTo(-L + e + p[4] * s, low + d); c.closePath();
    c.fillStyle = f.red > 0.02 ? mix(SIDE, REDSIDE, f.red) : `rgb(${SIDE})`; c.fill(); c.stroke();
    // the cut end
    c.beginPath();
    c.moveTo(L - e, top); c.lineTo(L, top + d); c.lineTo(L, low + d); c.lineTo(L - e, low); c.closePath();
    c.fillStyle = f.red > 0.02 ? mix(END, RED, f.red) : `rgb(${END})`; c.fill(); c.stroke();
    // the front, with soft corners and a slight bend
    const r = Math.min(w * 0.3, 7), bend = p[8] * Math.min(f.l * 0.028, 7), left = -L + p[0] * s;
    const front = new Path2D();
    front.moveTo(left + r, top + p[6] * s * 0.4);
    front.quadraticCurveTo(0, top + bend, L - e, top + p[9] * s * 0.3);
    front.lineTo(L - e, low); front.quadraticCurveTo(0, low + bend * 0.6, left + r * 0.6, low);
    front.quadraticCurveTo(left, low, left, low - r); front.lineTo(left + p[5] * s * 0.5, top + r);
    front.quadraticCurveTo(left, top, left + r, top + p[6] * s * 0.4); front.closePath();
    c.fillStyle = f.red > 0.02 ? mix(FRONT, RED, f.red) : `rgb(${FRONT})`; c.fill(front);
    if (f.w > 7) {
      // browned where the oil caught it
      const brown = Math.min(L * 0.16, w * 0.9);
      c.save(); c.clip(front); c.globalAlpha = 0.5; c.fillStyle = `rgb(${f.red > 0.5 ? REDSIDE : SIDE})`;
      c.beginPath(); c.ellipse(left, top + w * 0.6, brown, w * 0.62, 0, 0, 7); c.ellipse(L - e, top + w * 0.35, brown * 0.7, w * 0.5, 0, 0, 7); c.fill(); c.restore();
    }
    c.stroke(front);
    // a pen mark or two
    if (f.w > 9 && L > 22) {
      c.globalAlpha = 0.55; c.lineWidth *= 0.7;
      const x = p[10] * L * 0.9, y = top + w * (0.4 + p[11] * 0.3);
      c.beginPath(); c.moveTo(x, y); c.lineTo(x + Math.min(L * 0.35, 26), y + p[3]); c.stroke();
      c.globalAlpha = 1;
    }
    c.restore();
  }
}

/** The short way round from one angle to another; a fry looks the same turned by half. */
function near(to, from) {
  let d = (to - from) % Math.PI;
  if (d > Math.PI / 2) d -= Math.PI;
  if (d < -Math.PI / 2) d += Math.PI;
  return d;
}
