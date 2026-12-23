// The parts of each page you can play with. Each starts when its element is on
// the page, and cleans up after itself when you leave.

export const toys = {
  /* home: pointing at a sentence turns the fries into it */
  ".asks ul"(ul, { $$, narrow, scrolled, nearest, look }) {
    const section = ul.closest("section"), stage = section.querySelector(".stage"), links = $$("a", ul), fading = [section.querySelector("h2"), ...ul.children];
    const on = (a) => {
      ul.classList.add("on");
      links.forEach((l) => l.classList.toggle("now", l === a));
      if (stage.dataset.form !== a.dataset.form) { stage.dataset.form = a.dataset.form; look(); }
    };
    let pointed = 0;
    for (const a of links) {
      a.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch") { pointed = performance.now(); on(a); } });
      a.addEventListener("focus", () => on(a));
    }
    let y = -1;
    // Narrow: the picture is pinned above the list, and a sentence fades before it gets there.
    const fade = () => {
      const edge = narrow.matches ? stage.getBoundingClientRect().bottom : -1e4;
      for (const el of fading) { const o = Math.min(1, Math.max(0, (el.getBoundingClientRect().top - edge) / 44)); el.style.opacity = o === 1 ? "" : o; }
    };
    scrolled(() => {
      fade();
      if (scrollY === y || performance.now() - pointed < 600) return;
      y = scrollY;
      const a = nearest(links, innerHeight * (narrow.matches ? 0.58 : 0.5));
      if (!a.classList.contains("now")) queueMicrotask(() => on(a));
    });
  },

  /* home: a paper plane flies as far as you have scrolled */
  ".flight"(el, { $, calm, scrolled }) {
    const way = $(".way", el), reveal = $(".reveal", el), plane = $(".plane", el), long = way.getTotalLength();
    reveal.style.strokeDasharray = long;
    scrolled(() => {
      const b = el.getBoundingClientRect(), t = calm ? 0.62 : Math.min(1, Math.max(0, (innerHeight * 0.92 - b.top) / (innerHeight * 0.75 + b.height * 0.5))), at = t * long;
      reveal.style.strokeDashoffset = long - at;
      const p = way.getPointAtLength(at), q = way.getPointAtLength(Math.max(0, at - 6));
      plane.setAttribute("transform", `translate(${p.x} ${p.y}) rotate(${(Math.atan2(p.y - q.y, p.x - q.x) * 180) / Math.PI + 38})`);
    });
  },

  ".roll"(el, { calm, leaving }) {
    const names = el.dataset.names.split(","), ruler = document.createElement("span");
    let i = 0;
    const width = (t) => { ruler.textContent = t; ruler.style.cssText = "position:absolute;visibility:hidden"; el.append(ruler); const w = ruler.offsetWidth; ruler.remove(); return w; };
    const put = (t) => { const s = document.createElement("span"); s.textContent = t; return s; };
    if (calm) { el.textContent = names[0]; return; }
    const tick = setInterval(() => {
      if (document.hidden) return;
      const old = el.firstElementChild ?? put(el.textContent), fresh = put(names[(i = (i + 1) % names.length)]);
      const pad = parseFloat(getComputedStyle(el).paddingLeft) * 2;
      el.replaceChildren(old, fresh);
      el.style.width = `${width(fresh.textContent) + pad}px`;
      void el.offsetWidth; old.style.transform = fresh.style.transform = "translateY(-100%)";
      setTimeout(() => { if (el.contains(fresh)) { el.replaceChildren(fresh); fresh.style.transition = "none"; fresh.style.transform = ""; } }, 620);
    }, 1700);
    leaving(() => clearInterval(tick));
  },

  /* hey: the page does what you tell it */
  ".talk"(el, { $, $$, fries, fry, go, leaving, tell }) {
    const stage = el.closest("section").querySelector(".stage"), glow = $("#glow"), input = $("input", el), answer = $(".answer", el);
    const root = document.documentElement;
    let timer, sleepy, awake = false;
    const say = (t) => { answer.textContent = t; tell(t); };
    const hero = el.closest("section"), touch = matchMedia("(pointer: coarse)").matches;
    const wakeUp = () => {
      awake = true; el.classList.replace("asleep", "awake"); hero.classList.add("talking");
      if (touch) scrollTo({ top: 0, behavior: "smooth" });
      glow.classList.add("on"); fries.whole("frame"); fry.mood("listen"); fry.say("I'm listening.", 2500);
      say("");
      if (!touch) input.focus({ preventScroll: true });   // on a phone the keyboard would cover it all
    };
    const sleep = (last = "") => {
      awake = false; clearInterval(timer); clearTimeout(sleepy); el.classList.replace("awake", "asleep"); hero.classList.remove("talking");
      glow.classList.remove("on"); fries.whole(null); fries.params = {}; stage.dataset.form = "HEY"; fries.show(stage, "HEY"); fry.mood("idle"); if (last) fry.say(last, 2500);
    };
    const show = (form, params = {}) => { fries.whole(null); fries.params = params; stage.dataset.form = form; fries.show(stage, form); };
    const back = (ms) => { clearTimeout(sleepy); sleepy = setTimeout(() => { if (awake) { fries.params = {}; stage.dataset.form = "HEY"; fries.whole("frame"); } }, ms); };
    const PLACES = [[/night/, "/night/"], [/code|coding/, "/code/"], [/install|download|get/, "/start/"], [/home|front|first/, "/"]];
    const orders = [
      [/^(bye|stop|good ?night|go away|never ?mind)/, () => sleep("Bye!")],
      [/\b(light|bright)/, () => { delete root.dataset.dark; say("There you go."); }],
      [/\bdark/, () => { root.dataset.dark = ""; say("There you go."); }],
      [/\b(bigger|larger|zoom in)/, () => { root.style.fontSize = "120%"; say(""); }],
      [/\b(smaller|zoom out|normal)/, () => { root.style.fontSize = ""; say(""); }],
      [/\bscroll|\bdown\b/, () => { say(""); scrollBy({ top: innerHeight * 0.9, behavior: "smooth" }); }],
      [/what('s| is)? ?(the )?time|time is it/, () => {
        const d = new Date(); show("clock", { hours: (d.getHours() % 12) + d.getMinutes() / 60 });
        say(`It's ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.`); back(4500);
      }],
      [/timer|remind/, (t) => {
        const words = { three: 3, five: 5, ten: 10 }, n = Math.min(20, Number(/\d+/.exec(t)?.[0] ?? words[/three|five|ten/.exec(t)?.[0]] ?? 5));
        let left = n; clearInterval(timer); clearTimeout(sleepy); show("clock", { hours: 12 }); say(`${left}`);
        timer = setInterval(() => {
          left--; fries.params = { hours: 12 + ((n - left) / n) * 12 }; 
          if (left > 0) { say(`${left}`); return; }
          clearInterval(timer); say("Time's up."); fry.hop(); fries.poke(innerWidth / 2, innerHeight * 0.35); back(2600);
        }, 1000);
      }],
      [/music|play|song|dance/, () => { show("wave", { level: 1 }); say("No sound here, but they can dance."); back(6000); }],
      [/what can you do|help/, () => say("Here: dark and light, the time, a timer, bigger text, scrolling, music, and opening a page.")],
      [/\b(open|go|show|take)\b|page$/, (t) => {
        const to = PLACES.find(([r]) => r.test(t))?.[1];
        if (to) { say(""); glow.classList.remove("on"); go(to); } else say("On your computer I'd open it. This page only has pages.");
      }],
    ];
    const hear = (text) => {
      const t = text.toLowerCase().replace(/^hey,? fry[,.! ]*/, "").trim();
      input.value = ""; if (touch) input.blur();
      if (!t) return;
      const order = orders.find(([r]) => r.test(t));
      if (order) order[1](t); else say("On your computer, that would go to the model you chose. This page only knows a few tricks.");
    };
    $("[data-wake]", el).addEventListener("click", wakeUp);
    $("form", el).addEventListener("submit", (e) => { e.preventDefault(); hear(input.value); });
    $$(".try button", el).forEach((b) => b.addEventListener("click", () => hear(b.textContent)));
    const esc = (e) => { if (e.key === "Escape" && awake) { sleep("Bye!"); $("[data-wake]", el).focus({ preventScroll: true }); } };
    addEventListener("keydown", esc);
    leaving(() => { removeEventListener("keydown", esc); clearInterval(timer); clearTimeout(sleepy); glow.classList.remove("on"); });
    // Scrolled on: the fries are needed further down.
    const away = new IntersectionObserver(([e]) => { if (!awake) return; if (e.isIntersecting) { if (stage.dataset.form === "HEY") fries.whole("frame"); } else fries.whole(null); });
    away.observe(el); leaving(() => away.disconnect());
  },

  /* hey: point at the wave, and it is your turn */
  "[data-hush]"(el, { $, fries, fry, leaving }) {
    const text = $("[data-hushed]", el), was = text.textContent;
    let to = 1, level = 1;
    const tick = setInterval(() => { if (Math.abs(level - to) > 0.01) { level += (to - level) * 0.3; if (el.contains(fries.stage)) fries.params = { level }; } }, 40);
    leaving(() => clearInterval(tick));
    const set = (hush) => { to = hush ? 0.02 : 1; text.textContent = hush ? text.dataset.hushed : was; if (hush) fry.say("Sorry. Go on.", 1800); };
    el.addEventListener("pointerenter", (e) => { if (e.pointerType !== "touch") set(true); });
    el.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") set(false); });
    // A finger: a tap, not a scroll that happens to pass.
    let last = "", quiet;
    el.addEventListener("pointerdown", (e) => { last = e.pointerType; });
    el.addEventListener("click", () => { if (last !== "touch") return; set(true); clearTimeout(quiet); quiet = setTimeout(() => set(false), 2600); });
    leaving(() => clearTimeout(quiet));
  },

  /* hey: how much it asks */
  ".cast"(el, { $, $$, main, fry }) {
    const told = $(".told", main), all = $$("button", el);
    for (const b of all) b.addEventListener("click", () => {
      all.forEach((o) => o.setAttribute("aria-pressed", o === b));
      told.innerHTML = $("template", b).innerHTML;
      fry.say(b.dataset.quip, 3000);
    });
  },

  /* code: the line under a change, by the same rule as the real one */
  "[data-proof]"(el, { $, $$, look, fry }) {
    const line = $(".proof", el), stage = $(".stage", el);
    let state = { changed: false, tested: false, stale: false, broken: false };
    const draw = () => {
      const [text, form, red] = !state.tested ? ["! not checked", "bang", true]
        : state.stale ? ["! changed again after the last check", "bang", true]
        : state.failed ? ["✗ failing: 1 test in cart.test.ts", "cross", true]
        : ["✓ checked: 14 tests in cart.test.ts, types · 3 files, +41 −12", "check", false];
      line.textContent = text; line.classList.toggle("red", red); stage.dataset.form = form; look();
    };
    const acts = {
      test() { state = { ...state, tested: true, stale: false, failed: state.broken }; fry.say(state.broken ? "Something's off." : "Now you can believe me.", 2600); },
      change() { state = { ...state, broken: false, stale: state.tested }; fry.say("That test ran before your change.", 2600); if (!state.tested) fry.say("Still nobody ran a test.", 2600); },
      break() { state = { ...state, broken: true, stale: state.tested }; fry.say("Sneaky.", 2600); },
    };
    $$("[data-act]", el).forEach((b) => b.addEventListener("click", () => { acts[b.dataset.act](); draw(); }));
    draw();
  },

  /* code: one fry for each try */
  "[data-tally]"(el, { $, $$, fries, scrolled }) {
    const text = $("[data-tallied]", el), stage = $(".stage", el);
    let solved = 19;
    const set = () => { if (fries.stage === stage) fries.params = { solved, total: 27 }; };
    $$("input", el).forEach((r) => r.addEventListener("change", () => { solved = Number(r.value); text.textContent = r.dataset.text; set(); }));
    scrolled(set);
  },

  /* night: from dusk to morning, with the clock */
  "[data-night]"(el, { $$, fries, fry, reach, sill, tint, scrolled }) {
    const steps = $$("[data-hour]", el), body = document.body;
    const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
    const SKY = [[21, [56, 64, 159]], [24, [16, 21, 74]], [28.6, [12, 16, 60]], [30, [120, 104, 176]], [30.4, [255, 200, 160]], [31, [255, 233, 173]]];
    scrolled(() => {
      const at = sill(), mids = steps.map(reach);
      let hour = Number(steps[0].dataset.hour);
      if (mids[0] > at) hour = Math.max(21, hour - (mids[0] - at) / innerHeight);
      else for (let i = 0; i < steps.length; i++) {
        const h = Number(steps[i].dataset.hour);
        if (i === steps.length - 1 || mids[i + 1] > at) { const n = steps[i + 1]; hour = n ? h + (Number(n.dataset.hour) - h) * ((at - mids[i]) / (mids[i + 1] - mids[i])) : h; break; }
      }
      let k = SKY.findIndex(([h]) => h > hour); if (k < 1) k = SKY.length - 1;
      const [h0, a] = SKY[k - 1], [h1, b] = SKY[k], day = hour > 30.2;
      const sky = `rgb(${mix(a, b, Math.min(1, (hour - h0) / (h1 - h0)))})`;
      body.style.setProperty("--ground", sky); tint(sky);
      body.style.setProperty("--ink", day && !("dark" in document.documentElement.dataset) ? "#1a2391" : day ? "#1a2391" : "#eef1ff");
      if (fries.name === "clock") fries.params = { hours: hour };
      fry.mood(day ? "happy" : "sleep");
    });
  },

  ".report"(el, { $$, $, fry, tell }) {
    $$("li", el).forEach((li, i) => {
      const note = $("small", li), was = note.textContent;
      $$("button", li).forEach((b) => b.addEventListener("click", () => {
        const yes = b.dataset.say === "yes", again = b.getAttribute("aria-pressed") === "true";
        $$("button", li).forEach((o) => o.setAttribute("aria-pressed", !again && o === b));
        li.className = again ? "" : b.dataset.say;
        note.textContent = again ? was : yes ? "In your folder now, not committed. You look it over first." : "Thrown away. Your folder never saw it.";
        tell(note.textContent); fry.say(again ? "Changed your mind?" : `fry night ${b.dataset.say} ${i + 1}`, 2600);
      }));
    });
  },

  /* start */
  "[data-install]"(el, { $, $$, fry, tell }) {
    const code = $(".cmd code", el), copy = $(".cmd button", el), then = $$("[data-os]", el.closest("main"));
    const COMMANDS = {
      unix: "curl -fsSL https://raw.githubusercontent.com/shashank-jain1/fry/main/install.sh | sh",
      windows: "irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex",
    };
    const pick = (os) => { code.textContent = COMMANDS[os === "windows" ? "windows" : "unix"]; then.forEach((p) => { p.hidden = !p.dataset.os.split(" ").includes(os); }); };
    const mine = /Win/.test(navigator.userAgent) ? "windows" : /Mac|iPhone|iPad/.test(navigator.userAgent) ? "mac" : "linux";
    $$(".pick input", el).forEach((r) => { r.checked = r.value === mine; r.addEventListener("change", () => pick(r.value)); });
    pick(mine);
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(code.textContent); copy.textContent = "Copied"; fry.hop(); fry.say("Now paste it in a terminal.", 3500); tell("Copied"); }
      catch { getSelection().selectAllChildren(code); copy.textContent = "Selected: press copy"; }
      setTimeout(() => { copy.textContent = "Copy"; }, 2200);
    });
  },
};
