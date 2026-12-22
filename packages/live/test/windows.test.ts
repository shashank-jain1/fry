import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LiveController } from "../src/controller.js";
import { type HelperApi, type HelperEvent, startHelper } from "../src/helper.js";
import type { RawNode } from "../src/tree.js";
import { windowsHelper } from "../src/windows.js";
import { buildForm, sayToFile } from "./fixtures/windows/form.js";

// Phase 10 §9: the Windows driver against real apps. It moves the mouse and types, so on a PC
// someone is using it runs only when asked for: FRY_WINDOWS_DESKTOP_TESTS=1. CI sets it.
const skip = process.platform !== "win32" || process.env.FRY_WINDOWS_DESKTOP_TESTS !== "1";
const APP = "Fry Form";
const OUT = process.env.FRY_TEST_OUT;
if (OUT) mkdirSync(OUT, { recursive: true });

const walk = (n: RawNode): RawNode[] => [n, ...(n.children ?? []).flatMap(walk)];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const show = (all: RawNode[]) => all.map((n) => `${n.path.join(".")} ${n.role} "${n.name}" ${n.text ?? ""} [${(n.states ?? []).join(" ")}]`).join("\n");

describe.skipIf(skip)("Fry Live on Windows", () => {
  let helper: HelperApi;
  let form: ChildProcess;
  let printed = "";
  const events: HelperEvent[] = [];
  const times: Record<string, number> = {};
  const started: ChildProcess[] = [];

  const waitFor = async (check: () => Promise<boolean> | boolean, what: string, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; the app printed:\n${printed}`);
      await wait(30);
    }
  };
  const saw = (text: string) => waitFor(() => printed.includes(text), JSON.stringify(text), 3000);
  const find = async (role: string, name: string, app = APP) => {
    const all = walk((await helper.tree(app)).root);
    const hit = all.find((n) => n.role === role && n.name === name);
    if (!hit) throw new Error(`no ${role} "${name}" in:\n${show(all)}`);
    return hit;
  };
  const target = (n: RawNode, app = APP) => ({ app, path: n.path, role: n.role, name: n.name });
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try {
      return await work();
    } finally {
      times[name] = Math.round((performance.now() - t) * 10) / 10;
    }
  };

  beforeAll(async () => {
    // GitHub's Windows has animations off, and the light would rightly stand still.
    process.env.FRY_ORB_MOTION = "1";
    await timed("compile the driver", () => windowsHelper());
    form = spawn(buildForm(), [], { stdio: ["ignore", "pipe", "inherit"] });
    form.stdout!.on("data", (b: Buffer) => (printed += b.toString()));
    helper = await timed("start the driver", () => startHelper());
    helper.onEvent((e) => events.push(e));
    await waitFor(() => /^ready/m.test(printed) && printed.includes("wpf ready"), "the form");
    await waitFor(async () => (await helper.apps()).some((a) => a.name === APP && a.windows.length === 2), "its windows").catch(async (e: unknown) => {
      console.log(JSON.stringify(await helper.apps(), null, 1));
      throw e;
    });
    await helper.startInput();
  }, 120_000);

  afterAll(async () => {
    await helper?.stop();
    form?.kill();
    for (const p of started) if (p.pid) spawnSync("taskkill", ["/pid", String(p.pid), "/T", "/F"], { stdio: "ignore" });
    console.log("Windows driver timings (ms):", JSON.stringify(times));
  });

  it("has what it needs", async () => {
    expect(await helper.hello()).toMatchObject({ backend: "windows", platform: "windows", shell: "windows" });
    expect(await helper.takeover()).toEqual({ available: true });
    expect(await helper.locked()).toEqual({ locked: false });
  });

  it("reads an app that has only just started", async () => {
    const program = buildForm();
    const took: number[] = [];
    for (let i = 0; i < 6; i++) {
      const pids = new Set((await helper.apps()).flatMap((a) => (a.name === APP ? [a.windows.length] : [])));
      const again = spawn(program, [], { stdio: ["ignore", "ignore", "inherit"] });
      await waitFor(async () => (await helper.apps()).some((a) => a.name === APP && !pids.has(a.windows.length)), "another form");
      const t = performance.now();
      const tree = await helper.tree(APP);
      took.push(Math.round(performance.now() - t));
      expect(tree.root.children!.length).toBeGreaterThan(2);
      again.kill();
      await waitFor(async () => (await helper.apps()).some((a) => a.name === APP && a.windows.length === 2), "it to close");
    }
    console.log("trees of an app that just started (ms):", took.join(", "));
  }, 90_000);

  it("reads controls with the names a person would give them", async () => {
    const tree = await timed("tree: form", () => helper.tree(APP));
    const all = walk(tree.root);
    console.log(show(all).split("\n").slice(0, 80).join("\n"));
    const has = (role: string, name: string) => all.some((n) => n.role === role && n.name === name);
    for (const [role, name] of [["text", "Name"], ["text", "Phone"], ["password text", "Password"], ["check box", "I agree"], ["combo box", "Size"], ["slider", "Volume"], ["button", "Send"], ["text", "Notes"], ["list", "Items"], ["menu item", "File"], ["text", "City"], ["check box", "Fast delivery"]] as const) {
      expect(has(role, name), `${role} "${name}" in\n${show(all)}`).toBe(true);
    }
    expect(tree.root.children!.map((c) => c.name)).toEqual(expect.arrayContaining(["Fry form", "Fry WPF form"]));
    expect(all.find((n) => n.role === "password text")).toMatchObject({ password: true });
    expect(all.filter((n) => n.role === "list item").length).toBeLessThan(150);
    // A closed menu is not read.
    expect(all.filter((n) => n.name === "Say Hello")).toEqual([]);
  });

  it("fills in and sends the form, and the app reacts as to typing", async () => {
    await timed("set text", async () => helper.act({ ...target(await find("text", "Name")), action: "set", text: "Ada Lovelace – ✓" }));
    await saw("changed: Ada Lovelace – ✓");
    expect(await helper.act({ ...target(await find("check box", "I agree")), action: "toggle", on: true })).toMatchObject({ changed: true });
    expect(await helper.act({ ...target(await find("check box", "I agree")), action: "toggle", on: true })).toMatchObject({ changed: false });
    await helper.act({ ...target(await find("slider", "Volume")), action: "set", text: "55" });
    await helper.act({ ...target(await find("text", "Notes")), action: "set", text: "one\ntwo" });
    const send = await find("button", "Send");
    await timed("click", () => helper.act({ ...target(send), action: "click" }));
    await timed("settle", () => helper.settle(APP));
    await saw("Sent: Ada Lovelace – ✓ agree=true size=Small volume=55 notes=7");
    await find("label", "Sent: Ada Lovelace – ✓ agree=true size=Small volume=55 notes=7");
  });

  it("picks from a list that drops down", async () => {
    await helper.act({ ...target(await find("combo box", "Size")), action: "click" });
    await helper.settle(APP);
    await helper.act({ ...target(await find("list item", "Large")), action: "click" });
    await helper.settle(APP);
    expect((await find("combo box", "Size")).text).toBe("Large");
    // The app knows too, not only the control.
    await helper.act({ ...target(await find("button", "Send")), action: "click" });
    await saw("agree=true size=Large");
  });

  it("opens a menu and picks from it", async () => {
    await helper.act({ ...target(await find("menu item", "File")), action: "click" });
    await helper.settle(APP);
    await helper.act({ ...target(await find("menu item", "Say Hello")), action: "click" });
    await saw("hello");
  });

  it("works in WPF", async () => {
    await helper.act({ ...target(await find("text", "City")), action: "set", text: "Porto" });
    await helper.act({ ...target(await find("check box", "Fast delivery")), action: "toggle", on: true });
    await helper.act({ ...target(await find("button", "Save")), action: "click" });
    await saw("Saved: Porto fast=true");
  });

  it("does not wait for a dialog to close", async () => {
    const ask = await find("button", "Ask me");
    await timed("click that opens a dialog", () => helper.act({ ...target(ask), action: "click" }));
    expect(times["click that opens a dialog"]).toBeLessThan(900);
    await helper.settle(APP);
    await helper.act({ ...target(await find("button", "No")), action: "click" });
    await saw("answer: throw away");
  });

  it("refuses password fields, whichever way", async () => {
    const field = await find("password text", "Password");
    await expect(helper.act({ ...target(field), action: "set", text: "x" })).rejects.toThrow(/password field/);
    await expect(helper.act({ ...target(field), action: "read" })).rejects.toThrow(/password field/);
    await helper.act({ ...target(field), action: "focus" });
    await expect(helper.keys({ text: "x", app: APP })).rejects.toThrow(/password field/);
  });

  it("types and presses shortcuts in the right app", async () => {
    await helper.act({ ...target(await find("text", "Name")), action: "focus" });
    await helper.keys({ combo: "ctrl+a", app: APP });
    await timed("type 60 characters", () => helper.keys({ text: "Grace Hopper wrote this with real keys, naïve and quick 👍🏽.", app: APP }));
    await saw("changed: Grace Hopper wrote this with real keys, naïve and quick 👍🏽.");
    await helper.keys({ combo: "ctrl+h", app: APP });
    await waitFor(() => printed.split("hello").length === 3, "the shortcut");
    await expect(helper.keys({ combo: "hyper+q" })).rejects.toThrow(/not a key to hold/);
  });

  it("selects a row and scrolls a long list", async () => {
    await helper.act({ ...target(await find("list item", "Item 3")), action: "select" });
    await saw("row: 3");
    await helper.act({ ...target(await find("list", "Items")), action: "scroll" });
    await helper.act({ ...target(await find("page tab", "Advanced")), action: "click" });
    await saw("tab: Advanced");
  });

  it("clicks with the mouse only what is really there", async () => {
    expect(await helper.act({ ...target(await find("image", "Plate")), action: "click" })).toMatchObject({ via: "mouse" });
    await saw("plate: 1");
  });

  it("finds an element again after the window was rebuilt, and refuses one that changed", async () => {
    const send = await find("button", "Send");
    const out = walk((await helper.tree(APP)).root).find((n) => n.name.startsWith("Sent:"))!;
    await helper.act({ ...target(await find("button", "Rebuild")), action: "click" });
    await saw("rebuilt");
    const before = printed.split("Sent:").length;
    await helper.act({ ...target(send), action: "click" });
    await waitFor(() => printed.split("Sent:").length > before, "a second send");
    await helper.settle(APP);
    await expect(helper.act({ ...target(out), action: "read" })).rejects.toThrow(/no longer there/);
    await expect(helper.act({ app: APP, path: [0, 0, 99], role: "button", name: "Nothing", action: "click" })).rejects.toThrow(/no longer there/);
  });

  it("takes pictures, leaves apps out, and clicks where the picture says", async () => {
    const f = await timed("frame", () => helper.frame(1280, { app: APP }));
    expect(f.width).toBeLessThanOrEqual(1280);
    expect(Buffer.from(f.png, "base64").subarray(1, 4).toString()).toBe("PNG");
    const pid = (await helper.apps()).find((a) => a.name === APP)!.pid;
    const without = await helper.frame(1280, { hidePids: [pid], grid: true, paint: [[0, 0, 100, 100]] });
    expect(without.grid).toBe(100);
    expect(without.png).not.toBe(f.png);
    if (OUT) {
      writeFileSync(join(OUT, "form.png"), Buffer.from(f.png, "base64"));
      writeFileSync(join(OUT, "without.png"), Buffer.from(without.png, "base64"));
    }
    const [x, y, w, h] = (await helper.bounds(target(await find("image", "Plate")))).screen!;
    const clicks = printed.split("plate:").length;
    await helper.pointer({ x: x + w / 2, y: y + h / 2, button: "left", app: APP });
    await waitFor(() => printed.split("plate:").length > clicks, "the click");
  });

  it("marks elements, shows its state and asks", async () => {
    const [x, y, w, h] = (await helper.bounds(target(await find("image", "Plate")))).screen!;
    await helper.shell("Status", [JSON.stringify({ state: "live", app: APP, actions: 3, next: ["click Send"] })]);
    await helper.shell("Show", [JSON.stringify([{ kind: "box", x, y, w, h, text: "click Plate" }])]);
    await helper.shell("Ask", ["call-1", "Fry Form: press Send"]);
    const state = JSON.parse((await helper.shell("Marks")).result as string) as { marks: unknown[]; asks: { id: string; allow: number[] }[]; bar: string; visible: boolean };
    expect(state).toMatchObject({ marks: [{ kind: "box", x, y, w, h, text: "click Plate" }], asks: [{ id: "call-1" }], bar: `Fry · live · ${APP} · 3`, visible: true });
    if (OUT) writeFileSync(join(OUT, "overlay.png"), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    // Its own marks do not get in the way of a click.
    const clicks = printed.split("plate:").length;
    await helper.act({ ...target(await find("image", "Plate")), action: "click" });
    await waitFor(() => printed.split("plate:").length > clicks, "a click through the mark");
    // Fry never presses its own Allow; the user's click does, and the app keeps the focus.
    const [ax, ay, aw, ah] = state.asks[0]!.allow as [number, number, number, number];
    await expect(helper.pointer({ x: ax + aw / 2, y: ay + ah / 2, button: "left", app: APP })).rejects.toThrow(/Fry's own question/);
    await helper.pointer({ x: ax + aw / 2, y: ay + ah / 2, button: "left" });
    await waitFor(() => events.some((e) => e.event === "shell-answer" && e.id === "call-1" && e.decision === "allow"), "the answer", 3000);
    expect((await helper.apps()).find((a) => a.name === APP)!.windows.some((win) => win.active)).toBe(true);
    await helper.shell("Clear");
  });

  it("lights up the edges of the screen, moving, and out of the way", async () => {
    const orb = async () => (JSON.parse((await helper.shell("Marks")).result as string) as { orb: { state: string; look: string; text: string; frames: number; at: number[] } | null }).orb;
    for (const [state, text] of [["listening", undefined], ["working", "open my notes"], ["speaking", "Done."], ["asking", undefined]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, look: "glow", ...(text ? { text } : {}) })]);
      await wait(700);
      const a = await orb();
      await wait(500);
      const b = await orb();
      expect(b).toMatchObject({ state, look: "glow", text: text ?? (state === "asking" ? "Yes or no?" : "") });
      expect(b!.frames, state).toBeGreaterThan(a!.frames + 4);
      const [one, two] = [await helper.frame(1280, { keepOverlay: true }), (await wait(200), await helper.frame(1280, { keepOverlay: true }))];
      expect(one.png !== two.png, `${state} moves`).toBe(true);
      console.log(`light while ${state}: ${(b!.frames - a!.frames) * 2} pictures a second`);
      if (OUT) writeFileSync(join(OUT, `glow-${state}.png`), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    }
    await helper.shell("Orb", [JSON.stringify({ state: "asleep", look: "glow" })]);
    expect(await orb()).toBeNull();
  });

  it("shows the orb, moving, in each of its states", async () => {
    const orb = async () => (JSON.parse((await helper.shell("Marks")).result as string) as { orb: { state: string; text: string; frames: number; at: number[] } | null }).orb;
    for (const [state, text] of [["listening", undefined], ["thinking", undefined], ["working", "Opening Notepad"], ["speaking", "It is ten past four."], ["asking", "Send the form? Yes or no?"]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, ...(text ? { text } : {}) })]);
      await wait(350);
      const a = await orb();
      await wait(350);
      const b = await orb();
      expect(b).toMatchObject({ state, ...(text ? { text } : {}) });
      expect(b!.frames, state).toBeGreaterThan(a!.frames + 4);
      if (OUT) writeFileSync(join(OUT, `orb-${state}.png`), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    }
    // It never takes the focus or a click, and it is not in the model's pictures.
    expect((await helper.apps()).some((a) => a.windows.some((w) => w.active))).toBe(true);
    await helper.shell("Clear");
    expect(await orb()).not.toBeNull();
    await helper.shell("Orb", [JSON.stringify({ state: "asleep" })]);
    expect(await orb()).toBeNull();
  });

  it("sends the assistant away with Escape, and gives the key back", async () => {
    const pressed = async (state: Record<string, unknown>) => {
      await helper.shell("Orb", [JSON.stringify(state)]);
      await wait(300);
      events.length = 0;
      await helper.keys({ combo: "Escape" });
      await wait(400);
      return events.filter((e) => e.event === "shell-command").map((e) => (e as { command: string }).command);
    };
    expect(await pressed({ state: "listening", look: "glow" })).toEqual(["dismiss"]);
    // Fry's own Escape is for the app it works in.
    expect(await pressed({ state: "working", look: "glow", esc: false })).toEqual([]);
    expect(await pressed({ state: "speaking", look: "glow" })).toEqual(["dismiss"]);
    expect(await pressed({ state: "asleep", look: "glow" })).toEqual([]);
  });

  it("tells the user's input from its own", async () => {
    await helper.watch(true);
    await wait(300);
    events.length = 0;
    await helper.keys({ combo: "Escape", app: APP });
    await helper.act({ ...target(await find("image", "Plate")), action: "click" });
    await wait(300);
    expect(events.filter((e) => e.event === "user-input")).toEqual([]);
    // Another program pressing a key stands in for the user.
    execFileSync("powershell.exe", ["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('{F15}')"]);
    await waitFor(() => events.some((e) => e.event === "user-input"), "user input", 3000);
    await helper.watch(false);
  });

  it("runs a whole batch through the controller", async () => {
    const live = new LiveController(helper, { apps: [APP], working: () => false });
    await live.init();
    const look = await timed("look", () => live.look(APP));
    const ref = (text: string) => new RegExp(`(e\\d+) ${text}`).exec(look.text)?.[1] ?? "none";
    const res = await timed("batch of 4", () =>
      live.act(APP, [
        { do: "set", ref: ref('text "Name"'), text: "Batch" },
        { do: "toggle", ref: ref('check box "I agree"'), on: false },
        { do: "set", ref: ref('slider "Volume"'), text: "10" },
        { do: "click", ref: ref('button "Send"'), expect: { appears: { name: "Sent: Batch agree=false" } } },
      ]),
    );
    expect(res.text).toContain("Done 4 of 4");
    expect(res.ok).toBe(true);
  });

  it("opens and drives apps that come with Windows", async () => {
    const live = new LiveController(helper, { apps: ["Notepad", "Windows Explorer"], working: () => false, previewMs: 0 });
    await live.init();
    console.log(await timed("open Notepad", () => live.openApp("Notepad")));
    await waitFor(async () => (await helper.apps()).some((a) => a.name === "Notepad"), "Notepad");
    const look = await timed("look Notepad", () => live.look("Notepad"));
    console.log(look.text);
    const field = /(e\d+) text/.exec(look.text)?.[1] ?? "none";
    const res = await live.act("Notepad", [{ do: "set", ref: field, text: "Written by Fry\nin two lines" }]);
    console.log(res.text);
    // The title gets a star; the elements are still the same ones.
    expect(res.text).toContain(`~ ${field} text`);
    expect(res.ok).toBe(true);
    expect((await live.look("Notepad")).text).toContain("Written by Fry");
    spawnSync("taskkill", ["/im", "notepad.exe", "/F"], { stdio: "ignore" });
  }, 60_000);

  it.each([
    ["Microsoft Edge", "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"],
    ["Google Chrome", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"],
  ])("fills in a web form in %s, and the page hears it", async (browser, program) => {
    if (!existsSync(program)) return console.warn(`${browser} is not on this PC`);
    const page = join(import.meta.dirname, "fixtures/form.html");
    started.push(spawn(program, [`--user-data-dir=${mkdtempSync(join(tmpdir(), "fry-web-"))}`, "--no-first-run", "--no-default-browser-check", "--new-window", page], { stdio: "ignore" }));
    await waitFor(async () => (await helper.apps()).some((a) => a.name === browser && a.windows.some((w) => w.title.includes("Fry web form"))), `the page in ${browser}`, 25_000).catch(async (e: unknown) => {
      console.log(JSON.stringify(await helper.apps()));
      if (OUT) writeFileSync(join(OUT, `no-${browser.replace(" ", "-")}.png`), Buffer.from((await helper.frame(1280)).png, "base64"));
      throw e;
    });
    const live = new LiveController(helper, { apps: [browser], working: () => false });
    await live.init();
    const look = await timed(`first look ${browser}`, () => live.look(browser));
    console.log(look.text.split("\n").slice(0, 60).join("\n"));
    const ref = (text: string) => new RegExp(`(e\\d+) ${text}`).exec(look.text)?.[1] ?? "none";
    const res = await timed(`batch ${browser}`, () =>
      live.act(browser, [
        { do: "set", ref: ref('text "City"'), text: "Porto" },
        { do: "set", ref: ref('text "Note"'), text: "two\nlines" },
        { do: "toggle", ref: ref('check box "Fast delivery"'), on: true },
        { do: "click", ref: ref('button "Save"'), expect: { appears: { name: "Saved: Porto fast=true" } } },
      ]),
    );
    console.log(res.text);
    expect(res.text).toContain("Done 4 of 4");
    expect(look.text).toContain('"Secret" [password field]');
    const again = await live.act(browser, [
      { do: "set", ref: ref('text "City"'), text: "Faro" },
      { do: "set", ref: ref('text "Note"'), text: "three" },
      { do: "set", ref: ref('text "City"'), text: "Braga" },
    ]);
    console.log(again.text);
    const after = (await live.look(browser)).text;
    expect(after).toContain('text "City" = "Braga"');
    expect(after).toContain('text "Note" = "three"');
    expect(after).toContain("Heard: Braga");
    expect((await timed(`picture ${browser}`, () => live.look(browser, { pixels: true }))).image?.width).toBeGreaterThan(300);
  }, 60_000);

  it("hears speech in a recording and leaves silence alone", async () => {
    const wav = join(mkdtempSync(join(tmpdir(), "fry-say-")), "said.wav");
    sayToFile(wav, '<break time="700ms"/>Fry, open the settings.<break time="1200ms"/>Yes.<break time="900ms"/>');
    events.length = 0;
    await helper.listen({ source: `file:${wav}`, partialMs: 700 });
    await helper.stream!(true);
    await waitFor(() => events.some((e) => e.event === "listen-ended"), "the end of the recording", 15_000);
    await helper.unlisten();
    const streamed = events.reduce((n, e) => n + (e.event === "sound" ? Buffer.from(e.pcm, "base64").length : 0), 0) / 32_000;
    console.log("streamed:", streamed, "s");
    expect(streamed).toBeGreaterThan(2);
    const kinds = events.filter((e) => e.event.startsWith("speech")).map((e) => (e.event === "speech-end" ? `${e.event} ${e.ms}` : e.event));
    console.log("speech:", kinds.join(", "));
    expect(kinds.filter((k) => k.startsWith("speech-end"))).toHaveLength(2);
    expect(kinds).toContain("speech-partial");
    const first = events.find((e) => e.event === "speech-end") as Extract<HelperEvent, { event: "speech-end" }>;
    expect(Buffer.from(first.wav, "base64").subarray(0, 4).toString()).toBe("RIFF");
  }, 30_000);

  it("speaks, or says in words that it cannot", async () => {
    // GitHub's machines have no sound card, so either is right here.
    const said = await timed("say", () => helper.say!("Hello.").then(() => "spoke", (e: Error) => e.message));
    console.log("say:", said);
    expect(said.length).toBeGreaterThan(3);
    await helper.hush!();
    const mic = await helper.listen({}).then(() => "a microphone", (e: Error) => e.message);
    console.log("listen:", mic);
    await helper.unlisten();
  });

  it("plays sound piece after piece, says when it is over, and is silent when told", async () => {
    // Quiet enough not to matter. GitHub's machines may have nothing to play it on.
    const piece = Buffer.alloc(9600).toString("base64");
    events.length = 0;
    const can = await helper.play!(piece, 24_000).then(() => true, (e: Error) => (console.log("play:", e.message), false));
    if (!can) return;
    await helper.play!(piece, 24_000);
    const played = () => events.filter((e) => e.event === "played").length;
    await waitFor(() => played() > 0, "the end of it", 5000);
    await wait(300);
    const before = played();
    await helper.play!(Buffer.alloc(24_000 * 4).toString("base64"), 24_000);
    await helper.hush!();
    await wait(300);
    expect(played()).toBe(before);
  });

  it("makes its words into sound", async () => {
    const { pcm, rate } = await helper.synth!("Hello there.");
    expect(rate).toBe(24_000);
    // More than half a second of it, and not silence.
    const sound = Buffer.from(pcm, "base64");
    expect(sound.length).toBeGreaterThan(24_000);
    expect(sound.some((b) => b !== 0)).toBe(true);
  });
});
