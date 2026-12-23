// Runs on every page: the fries, moving between pages, Fry himself, and the small effects.
import { Fries } from "./fries.js";
import { toys } from "./toys.js";

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const narrow = matchMedia("(max-width: 760px)");
const fries = new Fries($("#fries"), { still: calm });
const guy = $(".guy"), says = $(".says");
let main = $("#main"), leave = [];

/* ── Fry says ─────────────────────────────────────────── */
let mood = "idle", line = "", quiet;
export const fry = {
  mood(next) { mood = next; guy.dataset.mood = next; },
  say(text, ms = 5200) {
    if (text === line) return;
    line = text;
    clearTimeout(quiet);
    says.classList.remove("in"); guy.classList.remove("up");
    if (!text) return;
    quiet = setTimeout(() => {
      says.textContent = text; says.classList.add("in"); guy.classList.add("up");
      quiet = setTimeout(() => { says.classList.remove("in"); guy.classList.remove("up"); line = ""; }, ms);
    }, 180);
  },
  hop() { guy.classList.remove("hop"); void guy.offsetWidth; guy.classList.add("hop"); },
};
const POKES = ["Hey!", "That tickles.", "I'm working here.", "Salt goes on the fries, not on me.", "Try the other ones."];
let pokes = 0;
$("button", guy).addEventListener("click", () => { fry.hop(); fry.say(POKES[pokes++ % POKES.length], 2200); });
const pupils = $(".pupils", guy);
addEventListener("pointermove", (e) => {
  const b = guy.lastElementChild.getBoundingClientRect(), dx = e.clientX - (b.left + b.width / 2), dy = e.clientY - (b.top + b.height * 0.28), d = Math.hypot(dx, dy) || 1, r = Math.min(4, d / 40);
  pupils.setAttribute("transform", `translate(${(dx / d) * r} ${(dy / d) * r})`);
}, { passive: true });
if (!calm) (function blink() {
  setTimeout(() => { guy.classList.add("blink"); setTimeout(() => guy.classList.remove("blink"), 130); blink(); }, 2400 + Math.random() * 3600);
})();

/* ── salt: a few grains, each at its own depth ─────────── */
const salt = $("#salt"), grains = [];
for (let i = 0; i < (innerWidth < 760 ? 14 : 30); i++) {
  const g = document.createElement("i"), depth = 0.08 + Math.random() * 0.5;
  grains.push({ g, depth, x: Math.random(), y: Math.random(), turn: Math.random() * 90 });
  g.style.width = g.style.height = `${3 + depth * 9}px`;
  salt.append(g);
}
let mx = 0, my = 0;
if (!calm) addEventListener("pointermove", (e) => { mx = e.clientX / innerWidth - 0.5; my = e.clientY / innerHeight - 0.5; wake(); }, { passive: true });
function sprinkle() {
  for (const { g, depth, x, y, turn } of grains) {
    const h = innerHeight + 40, top = (((y * h - (calm ? 0 : scrollY * depth)) % h) + h) % h - 20;
    g.style.transform = `translate(${x * innerWidth - mx * depth * 90}px, ${top - my * depth * 60}px) rotate(${turn + (calm ? 0 : scrollY * depth * 0.2)}deg)`;
  }
}

/* ── which form is on, as the page scrolls ─────────────── */
const middle = (el) => { const b = el.getBoundingClientRect(); return b.top + b.height / 2; };
/* A story's step begins where the last one ends. On a narrow window its words stand
   still under the picture, so a step is on from the moment it comes up from below. */
const reach = (step) => (narrow.matches ? step.getBoundingClientRect().top : middle(step));
const sill = () => innerHeight * (narrow.matches ? 0.8 : 0.5);
const nearest = (list, at = innerHeight / 2) => {
  let best = null, least = Infinity;
  for (const el of list) { const d = Math.abs(middle(el) - at); if (d < least) { least = d; best = el; } }
  return best;
};
let doodles = [], stages = [], stories = [], speakers = [], ground = "";
function look() {
  for (const { stage, steps } of stories) {
    const at = sill(), step = narrow.matches ? steps.findLast((s) => reach(s) <= at) ?? steps[0] : nearest(steps, at);
    if (step && stage.dataset.form !== step.dataset.form) stage.dataset.form = step.dataset.form;
    for (const s of steps) s.classList.toggle("now", s === step);
  }
  const stage = nearest(stages);
  if (stage) fries.show(stage, stage.dataset.form);
  const who = nearest(speakers);
  if (who && who !== look.who) { look.who = who; if (!narrow.matches) fry.say(who.dataset.say); if (!narrow.matches) guy.classList.toggle("away", !who.matches(".hero, .next") && !who.closest(".hero")); if (who.dataset.mood) fry.mood(who.dataset.mood); }
  // Narrow: only at the very top and the very end, where he covers nothing.
  if (narrow.matches) guy.classList.toggle("away", scrollY > 50 && scrollY + innerHeight < document.documentElement.scrollHeight - 50);
  sprinkle();
  if (!calm) for (const { d, depth } of doodles) {
    const b = d.parentElement.getBoundingClientRect();
    if (b.bottom > -300 && b.top < innerHeight + 300) d.style.transform = `translateY(${(b.top + b.height / 2 - innerHeight / 2) * depth}px) rotate(${(b.top - innerHeight / 2) * depth * 0.05}deg)`;
  }
  for (const f of onScroll) f();
}
const onScroll = new Set();
let asked = false;
function wake() { if (!asked) { asked = true; requestAnimationFrame(() => { asked = false; look(); }); } }
addEventListener("scroll", wake, { passive: true });
addEventListener("resize", wake);

/* ── words that rise ───────────────────────────────────── */
const seen = new IntersectionObserver((list) => {
  for (const e of list) if (e.isIntersecting) { e.target.classList.add("in"); seen.unobserve(e.target); }
}, { rootMargin: "0px 0px -8% 0px" });
function rise(el) {
  let i = 0;
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), texts = [];
  while (walk.nextNode()) texts.push(walk.currentNode);
  for (const t of texts) {
    const bits = t.data.split(/([ \n]+)/).map((w) => {
      if (!w.trim()) return w ? " " : "";
      const s = document.createElement("span");
      s.className = "w"; s.style.setProperty("--i", i++); s.textContent = w;
      return s;
    });
    t.replaceWith(...bits);
  }
  seen.observe(el);
}

/* ── prints that follow the pointer ────────────────────── */
const PRINTS = ["mail", "timer", "check", "moon", "plane", "term", "note", "folder", "bug", "phone"], ON = ["#cbdcff", "#ffe9ad", "#ffd2c8", "#dfe7ff"];
let far = 0, px = 0, py = 0, print = 0;
function trail(e) {
  if (calm || !e.target.closest?.("[data-trail]")) { px = e.clientX; py = e.clientY; return; }
  far += Math.hypot(e.clientX - px, e.clientY - py); px = e.clientX; py = e.clientY;
  if (far < (e.touch ? 150 : 130)) return;
  far = 0;
  const f = document.createElement("figure");
  f.style.cssText = `left:${px}px;top:${py}px;--r:${Math.round(Math.random() * 28 - 14)}deg;--on:${ON[print % ON.length]}`;
  f.innerHTML = `<svg viewBox="0 0 100 96"><use href="#d-${PRINTS[print++ % PRINTS.length]}"/></svg>`;
  f.addEventListener("animationend", () => f.remove());
  $("#trail").append(f);
}
addEventListener("pointermove", (e) => { if (e.pointerType !== "touch") trail(e); }, { passive: true });
// A finger that scrolls sends no more pointer moves, but it does send touches.
for (const type of ["touchstart", "touchmove"]) addEventListener(type, (e) => {
  const { clientX, clientY } = e.touches[0];
  if (type === "touchstart") { px = clientX; py = clientY; far = 0; } else trail({ target: e.target, clientX, clientY, touch: true });
}, { passive: true });

/* ── a page arrives ────────────────────────────────────── */
const bar = $('meta[name="theme-color"]');
/** The browser's own bars take the colour of the page. */
function tint(color) { if (bar.content !== color) bar.content = color; }
function arrive() {
  main = $("#main");
  stages = $$(".stage", main);
  stories = $$(".story", main).map((s) => ({ stage: $(".stage", s), steps: $$(".step", s) }));
  speakers = $$("[data-say]", main);
  doodles = $$(".doodle", main).map((d) => ({ d, depth: Number(d.dataset.depth) }));
  look.who = null;
  onScroll.clear();
  $$("[data-rise]", main).forEach(rise);
  fry.mood(document.body.dataset.page === "night" ? "sleep" : "idle");
  fries.params = {};
  fries.whole(null);
  const tools = { $, $$, main, fries, fry, go, calm, narrow, reach, sill, nearest, look, tint, scrolled: (f) => { onScroll.add(f); f(); }, leaving: (f) => leave.push(f), tell: (t) => { $("#live").textContent = t; } };
  for (const [selector, start] of Object.entries(toys)) for (const el of $$(selector, main)) start(el, tools);
  look();
}

/* ── moving between pages ──────────────────────────────── */
let busy = false, shown = location.pathname;
async function go(url, { back = false } = {}) {
  if (busy) return;
  busy = true;
  const to = new URL(url, location.href);
  const page = fetch(to).then((r) => (r.ok || r.status === 404 ? r.text() : Promise.reject(new Error(r.status))));
  page.catch(() => {});
  try {
    let gone = false;
    await fries.cover(async () => {
      const doc = new DOMParser().parseFromString(await page, "text/html"), next = $("#main", doc);
      if (!next) { gone = true; return; }
      leave.forEach((f) => f()); leave = [];
      if (!back) history.pushState(null, "", to);
      shown = to.pathname;
      document.title = doc.title;
      tint($('meta[name="theme-color"]', doc).content);
      document.body.style.cssText = "";
      document.body.dataset.ground = doc.body.dataset.ground;
      document.body.dataset.page = doc.body.dataset.page;
      $("#main").replaceWith(next);
      $$("nav a").forEach((a) => (a.pathname === to.pathname ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
      scrollTo({ top: 0, behavior: "instant" });
      arrive();
      const spot = to.hash && document.getElementById(to.hash.slice(1));
      if (spot) { spot.scrollIntoView({ behavior: "instant" }); look(); }
      $("#main").focus({ preventScroll: true });
      $("#live").textContent = doc.title;
    });
    if (gone) location.href = to;
  } catch { location.href = to; }
  busy = false;
  // Back or forward was pressed while the page changed: follow it.
  if (location.pathname !== shown) go(location.href, { back: true });
}
addEventListener("click", (e) => {
  const a = e.target.closest?.("a");
  if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target || a.origin !== location.origin) return;
  if (a.pathname === location.pathname) { if (!a.hash) { e.preventDefault(); scrollTo({ top: 0, behavior: calm ? "instant" : "smooth" }); } return; }
  e.preventDefault();
  go(a.href);
});
history.scrollRestoration = "manual";
if (location.hash) addEventListener("load", () => document.getElementById(location.hash.slice(1))?.scrollIntoView({ behavior: "instant" }));
addEventListener("popstate", () => { if (location.pathname !== shown) go(location.href, { back: true }); });

arrive();
