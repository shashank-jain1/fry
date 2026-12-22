import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LiveController } from "../src/controller.js";
import { macHelper } from "../src/macos.js";
import { type HelperApi, type HelperEvent, startHelper } from "../src/helper.js";
import type { RawNode } from "../src/tree.js";

// Phase 9 §8: the macOS driver against real apps. It moves the mouse and types, so on a Mac
// someone is using it runs only when asked for: FRY_MAC_DESKTOP_TESTS=1. CI sets it.
const skip = process.platform !== "darwin" || process.env.FRY_MAC_DESKTOP_TESTS !== "1";
const FIXTURE = join(import.meta.dirname, "fixtures/macos/form.swift");

const walk = (n: RawNode): RawNode[] => [n, ...(n.children ?? []).flatMap(walk)];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(skip)("Fry Live on macOS", () => {
  let helper: HelperApi;
  let form: ChildProcess;
  let printed = "";
  const events: HelperEvent[] = [];
  const times: Record<string, number> = {};
  const others: string[] = [];

  const waitFor = async (check: () => Promise<boolean> | boolean, what: string, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; the app printed:\n${printed}`);
      await wait(30);
    }
  };
  const saw = (text: string) => waitFor(() => printed.includes(text), JSON.stringify(text), 3000);
  const find = async (role: string, name: string, app = "form") => {
    const all = walk((await helper.tree(app)).root);
    const hit = all.find((n) => n.role === role && n.name === name);
    if (!hit) throw new Error(`no ${role} "${name}" in:\n${all.map((n) => `${n.path.join(".")} ${n.role} "${n.name}" ${n.text ?? ""}`).join("\n")}`);
    return hit;
  };
  const target = (n: RawNode, app = "form") => ({ app, path: n.path, role: n.role, name: n.name });
  const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const t = performance.now();
    try {
      return await work();
    } finally {
      times[name] = Math.round((performance.now() - t) * 10) / 10;
    }
  };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-form-"));
    execFileSync("swiftc", ["-o", join(dir, "form"), FIXTURE], { stdio: "inherit" });
    form = spawn(join(dir, "form"), [], { stdio: ["ignore", "pipe", "inherit"] });
    form.stdout!.on("data", (b: Buffer) => (printed += b.toString()));
    // GitHub's Macs have "Reduce motion" on, and the orb would rightly stand still.
    helper = await startHelper({ env: { ...process.env, FRY_ORB_MOTION: "1" } });
    helper.onEvent((e) => events.push(e));
    await waitFor(() => printed.includes("ready"), "the form");
    await waitFor(async () => (await helper.apps()).some((a) => a.name === "form" && a.windows.length === 2), "its windows");
    await helper.startInput();
  }, 240_000);

  afterAll(async () => {
    await helper?.stop();
    form?.kill();
    for (const name of others) spawnSync("pkill", ["-x", name]);
    console.log("macOS driver timings (ms):", JSON.stringify(times));
  });

  it("has what it needs", async () => {
    const hello = await helper.hello();
    expect(hello).toMatchObject({ backend: "macos", platform: "macos", shell: "macos", permissions: { accessibility: true, screen: true } });
    expect(await helper.takeover()).toEqual({ available: true });
  });

  it("reads controls with the names a person would give them", async () => {
    const tree = await timed("tree: form", () => helper.tree("form"));
    const all = walk(tree.root);
    const has = (role: string, name: string) => all.some((n) => n.role === role && n.name === name);
    for (const [role, name] of [["text", "Name"], ["text", "Phone"], ["password text", "Password"], ["check box", "I agree"], ["combo box", "Size"], ["slider", "Volume"], ["button", "Send"], ["text", "Notes"], ["table", "Items"], ["menu", "File"]] as const) {
      expect(has(role, name), `${role} "${name}" in\n${all.map((n) => `${n.role} "${n.name}"`).join("\n")}`).toBe(true);
    }
    expect(tree.root.children!.map((c) => c.name)).toEqual(expect.arrayContaining(["Fry form", "Fry SwiftUI form"]));
    expect(all.find((n) => n.role === "password text")).toMatchObject({ password: true });
    // Of ten thousand rows, only those in view.
    const rows = all.filter((n) => n.role === "list item");
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.length).toBeLessThan(40);
    expect(rows[0]!.name).toBe("Item 1");
    // A closed menu is not read.
    expect(has("menu item", "Say Hello")).toBe(false);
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
    await timed("settle", () => helper.settle("form"));
    await saw("Sent: Ada Lovelace – ✓ agree=true size=Small volume=55 notes=7");
    await find("label", "Sent: Ada Lovelace – ✓ agree=true size=Small volume=55 notes=7");
  });

  it("picks from a pop-up menu", async () => {
    await helper.act({ ...target(await find("combo box", "Size")), action: "click" });
    await helper.settle("form");
    await helper.act({ ...target(await find("menu item", "Large")), action: "click" });
    await helper.settle("form");
    expect((await find("combo box", "Size")).text).toBe("Large");
  });

  it("opens a menu and picks from it", async () => {
    await helper.act({ ...target(await find("menu", "File")), action: "click" });
    await helper.settle("form");
    await helper.act({ ...target(await find("menu item", "Say Hello")), action: "click" });
    await saw("hello");
  });

  it("works in SwiftUI", async () => {
    const set = await helper.act({ ...target(await find("text", "City")), action: "set", text: "Porto" });
    // Not by writing the value: the field would show it and the app would never know.
    expect(set.via).not.toBe("value");
    const all = walk((await helper.tree("form")).root);
    const fast = all.find((n) => n.name === "Fast delivery" && n.actions?.includes("click"));
    expect(fast, all.map((n) => `${n.role} "${n.name}"`).join("\n")).toBeDefined();
    await helper.act({ ...target(fast!), action: "toggle", on: true });
    await helper.act({ ...target(await find("button", "Save")), action: "click" });
    await saw("Saved: Porto fast=true");
  });

  it("does not wait for a dialog to close", async () => {
    const ask = await find("button", "Ask me");
    await timed("click that opens a dialog", () => helper.act({ ...target(ask), action: "click" }));
    expect(times["click that opens a dialog"]).toBeLessThan(600);
    await helper.settle("form");
    await helper.act({ ...target(await find("button", "Throw away")), action: "click" });
    await saw("answer: throw away");
  });

  it("refuses password fields, whichever way", async () => {
    const field = await find("password text", "Password");
    await expect(helper.act({ ...target(field), action: "set", text: "x" })).rejects.toThrow(/password field/);
    await expect(helper.act({ ...target(field), action: "read" })).rejects.toThrow(/password field/);
    await helper.act({ ...target(field), action: "focus" });
    await expect(helper.keys({ text: "x", app: "form" })).rejects.toThrow(/password field/);
  });

  it("types and presses shortcuts in the right app", async () => {
    await helper.act({ ...target(await find("text", "Name")), action: "focus" });
    await helper.keys({ combo: "cmd+a", app: "form" });
    await timed("type 60 characters", () => helper.keys({ text: "Grace Hopper wrote this with real keys, naïve and quick 👍🏽.", app: "form" }));
    await saw("changed: Grace Hopper wrote this with real keys, naïve and quick 👍🏽.");
    await helper.keys({ combo: "cmd+h", app: "form" });
    await waitFor(() => printed.split("hello").length === 3, "the shortcut");
    await expect(helper.keys({ combo: "hyper+q" })).rejects.toThrow(/modifier/);
  });

  it("selects a row and scrolls a long list", async () => {
    await helper.act({ ...target(await find("list item", "Item 3")), action: "select" });
    await saw("row: 3");
    await helper.act({ ...target(await find("table", "Items")), action: "scroll" });
    await helper.settle("form");
    const rows = walk((await helper.tree("form")).root).filter((n) => /^Item \d+$/.test(n.name) && n.role === "list item");
    expect(rows.map((r) => Number(r.name.slice(5))).at(-1)).toBeGreaterThan(7);
  });

  it("clicks with the mouse only what is really there", async () => {
    const plate = await find("image", "Plate");
    expect(await helper.act({ ...target(plate), action: "click" })).toMatchObject({ via: "mouse" });
    await saw("plate: 1");
  });

  it("finds an element again after the window was rebuilt, and refuses one that changed", async () => {
    const send = await find("button", "Send");
    const out = walk((await helper.tree("form")).root).find((n) => n.name.startsWith("Sent:"))!;
    await helper.act({ ...target(await find("button", "Rebuild")), action: "click" });
    await saw("rebuilt");
    const before = printed.split("Sent:").length;
    await helper.act({ ...target(send), action: "click" });
    await waitFor(() => printed.split("Sent:").length > before, "a second send");
    await helper.settle("form");
    await expect(helper.act({ ...target(out), action: "read" })).rejects.toThrow(/no longer there/);
    await expect(helper.act({ app: "form", path: [0, 0, 99], role: "button", name: "Nothing", action: "click" })).rejects.toThrow(/no longer there/);
  });

  it("takes pictures, leaves apps out, and clicks where the picture says", async () => {
    const f = await timed("frame", () => helper.frame(1280, { app: "form" }));
    expect(f.width).toBeLessThanOrEqual(1280);
    expect(Buffer.from(f.png, "base64").subarray(1, 4).toString()).toBe("PNG");
    const pid = (await helper.apps()).find((a) => a.name === "form")!.pid;
    const without = await helper.frame(1280, { hidePids: [pid], grid: true, paint: [[0, 0, 100, 100]] });
    expect(without.grid).toBe(100);
    expect(without.png).not.toBe(f.png);
    if (process.env.FRY_TEST_OUT) {
      writeFileSync(join(process.env.FRY_TEST_OUT, "form.png"), Buffer.from(f.png, "base64"));
      writeFileSync(join(process.env.FRY_TEST_OUT, "without.png"), Buffer.from(without.png, "base64"));
    }
    const b = await helper.bounds(target(await find("image", "Plate")));
    const [x, y, w, h] = b.screen!;
    const clicks = printed.split("plate:").length;
    await helper.pointer({ x: x + w / 2, y: y + h / 2, button: "left", app: "form" });
    await waitFor(() => printed.split("plate:").length > clicks, "the click");
  });

  it("marks elements, shows its state and asks", async () => {
    const plate = await helper.bounds(target(await find("image", "Plate")));
    const [x, y, w, h] = plate.screen!;
    await helper.shell("Status", [JSON.stringify({ state: "live", app: "form", actions: 3, next: ["click Send"] })]);
    await helper.shell("Show", [JSON.stringify([{ kind: "box", x, y, w, h, text: "click Plate" }])]);
    await helper.shell("Ask", ["call-1", "form: press Send"]);
    const state = JSON.parse((await helper.shell("Marks")).result as string) as { marks: unknown[]; asks: unknown[]; bar: string; visible: boolean };
    expect(state).toMatchObject({ marks: [{ kind: "box", x, y, w, h, text: "click Plate" }], asks: [{ id: "call-1" }], bar: "Fry ● · form", visible: true });
    if (process.env.FRY_TEST_OUT) writeFileSync(join(process.env.FRY_TEST_OUT, "overlay.png"), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    // Its own marks do not get in the way of a click.
    const clicks = printed.split("plate:").length;
    await helper.act({ ...target(await find("image", "Plate")), action: "click" });
    await waitFor(() => printed.split("plate:").length > clicks, "a click through the mark");
    await helper.shell("Clear");
  });

  it("lights up the edges of the screen, moving, and says what it heard", async () => {
    const orb = async () => (JSON.parse((await helper.shell("Marks")).result as string) as { orb: { state: string; look: string; text: string } | null }).orb;
    for (const [state, text] of [["listening", undefined], ["working", "open my notes"], ["speaking", "Done."], ["asking", undefined]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, look: "glow", ...(text ? { text } : {}) })]);
      await wait(800);
      expect(await orb()).toMatchObject({ state, look: "glow", text: text ?? (state === "asking" ? "Yes or no?" : "") });
      const [a, b] = [await helper.frame(1280, { keepOverlay: true }), (await wait(150), await helper.frame(1280, { keepOverlay: true }))];
      expect(a.png !== b.png, `${state} moves`).toBe(true);
      if (process.env.FRY_TEST_OUT) writeFileSync(join(process.env.FRY_TEST_OUT, `glow-${state}.png`), Buffer.from(b.png, "base64"));
    }
    await helper.shell("Orb", [JSON.stringify({ state: "asleep", look: "glow" })]);
    expect(await orb()).toBeNull();
  });

  it("shows the orb, moving, in each of its states", async () => {
    const orb = async () => (JSON.parse((await helper.shell("Marks")).result as string) as { orb: { state: string; text: string; frames: number } | null }).orb;
    for (const [state, text] of [["listening", undefined], ["thinking", undefined], ["working", "Opening Notes"], ["speaking", "It is ten past four."], ["asking", "Send the form? Yes or no?"]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, ...(text ? { text } : {}) })]);
      await wait(600);
      expect(await orb()).toMatchObject({ state, ...(text ? { text } : {}) });
      // Nothing else on the screen moves, so two pictures differ only when the orb does.
      const [a, b] = [await helper.frame(1280, { keepOverlay: true }), (await wait(150), await helper.frame(1280, { keepOverlay: true }))];
      expect(a.png !== b.png, `${state} moves`).toBe(true);
      if (process.env.FRY_TEST_OUT) writeFileSync(join(process.env.FRY_TEST_OUT, `orb-${state}.png`), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    }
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
    await wait(300);
    events.length = 0;
    await helper.keys({ combo: "Escape", app: "form" });
    await helper.act({ ...target(await find("image", "Plate")), action: "click" });
    await wait(300);
    expect(events.filter((e) => e.event === "user-input")).toEqual([]);
    // Another program pressing a key stands in for the user. It stays a moment: the key of one that
    // ends at once is sometimes lost (26 of 100 on GitHub's Macs, and none of 100 when it stays).
    execFileSync("osascript", ["-l", "JavaScript", "-e", 'ObjC.import("CoreGraphics"); ObjC.import("Foundation"); const e = $.CGEventCreateKeyboardEvent($(), 56, true); const k = $.CGEventCreateKeyboardEvent($(), 124, true); $.CGEventPost(0, k); $.NSThread.sleepForTimeInterval(0.1);']);
    await waitFor(() => events.some((e) => e.event === "user-input"), "user input", 3000);
  });

  it("runs a whole batch through the controller", async () => {
    const live = new LiveController(helper, { apps: ["form"], working: () => false });
    await live.init();
    const look = await timed("look", () => live.look("form"));
    const ref = (text: string) => new RegExp(`(e\\d+) ${text}`).exec(look.text)?.[1] ?? "none";
    const res = await timed("batch of 4", () =>
      live.act("form", [
        { do: "set", ref: ref('text "Name"'), text: "Batch" },
        { do: "toggle", ref: ref('check box "I agree"'), on: false },
        { do: "set", ref: ref('slider "Volume"'), text: "10" },
        { do: "click", ref: ref('button "Send"'), expect: { appears: { name: "Sent: Batch agree=false" } } },
      ]),
    );
    expect(res.text).toContain("Done 4 of 4");
    expect(res.ok).toBe(true);
  });

  it("reads and drives apps that come with macOS", async () => {
    const live = new LiveController(helper, { apps: ["Calculator", "TextEdit", "Finder", "System Settings"], working: () => false, previewMs: 0 });
    await live.init();
    others.push("Calculator", "TextEdit", "System Settings");
    for (const app of ["Calculator", "TextEdit", "System Settings", "Finder"]) {
      const opened = await timed(`open ${app}`, () => live.openApp(app));
      console.log(opened);
      const look = await timed(`look ${app}`, () => live.look(app));
      console.log(look.text.split("\n").slice(0, 45).join("\n"));
    }
    await live.openApp("Calculator");
    const calc = await live.look("Calculator");
    const key = (name: string) => new RegExp(`(e\\d+) button "${name}"`).exec(calc.text)?.[1] ?? "none";
    const res = await timed("Calculator 7×6", () => live.act("Calculator", [{ do: "click", ref: key("7") }, { do: "click", ref: key("Multiply") }, { do: "click", ref: key("6") }, { do: "click", ref: key("Equals") }]));
    console.log(res.text);
    expect(res.ok).toBe(true);
    expect((await live.look("Calculator")).text.replace(/[\u200e\u200f]/g, "")).toMatch(/"42"/);
  }, 90_000);

  // Chrome for Testing stands for Chrome: on GitHub's Macs, Chrome and Edge wait for a person to allow their first start.
  it.each(["Safari", "Google Chrome for Testing"])("fills in a web form in %s, and the page hears it", async (browser) => {
    if (!existsSync(`/Applications/${browser}.app`)) return console.warn(`${browser} is not on this Mac`);
    others.push(browser);
    const page = join(import.meta.dirname, "fixtures/form.html");
    // Not waited for: `open` can hang until a browser has finished its first start.
    spawn("open", ["-a", browser, page, ...(browser === "Safari" ? [] : ["--args", "--use-mock-keychain", "--no-first-run", "--no-default-browser-check"])], { stdio: "ignore" });
    await waitFor(async () => (await helper.apps()).some((a) => a.name === browser && a.windows.some((w) => w.title.includes("Fry web form"))), `the page in ${browser}`, 25_000).catch(async (e: unknown) => {
      if (process.env.FRY_TEST_OUT) spawnSync("screencapture", ["-x", join(process.env.FRY_TEST_OUT, `no-${browser.replace(" ", "-")}.png`)], { timeout: 10_000 });
      console.log(JSON.stringify(await helper.apps()));
      throw e;
    });
    const live = new LiveController(helper, { apps: [browser], working: () => false });
    await live.init();
    const look = await timed(`first look ${browser}`, () => live.look(browser));
    console.log(look.text.split("\n").slice(0, 60).join("\n"));
    if (!look.text.includes('text "City"')) {
      await wait(2000);
      console.log("two seconds later:", (await live.look(browser)).text);
    }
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
    // Each text is in its own field, also when going back to one already filled in.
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

  it("compiles the driver once in a git checkout", async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, XDG_DATA_HOME: mkdtempSync(join(tmpdir(), "fry-build-")) };
    delete env.FRY_LIVE_HELPER;
    let builds = 0;
    const path = await timed("compile", () => macHelper({ env, onBuild: () => builds++ }));
    expect(existsSync(path)).toBe(true);
    expect(await macHelper({ env, onBuild: () => builds++ })).toBe(path);
    expect(builds).toBe(1);
  }, 200_000);

  it("hears speech in a recording and leaves silence alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-say-"));
    const wav = join(dir, "said.wav");
    execFileSync("say", ["-o", wav, "--data-format=LEI16@22050", "[[slnc 700]] Fry, open the settings. [[slnc 1200]] Yes. [[slnc 900]]"]);
    events.length = 0;
    await helper.listen({ source: `file:${wav}` });
    await helper.stream!(true);
    await waitFor(() => events.some((e) => e.event === "listen-ended"), "the end of the recording", 15_000);
    await helper.unlisten();
    const streamed = events.reduce((n, e) => n + (e.event === "sound" ? Buffer.from(e.pcm, "base64").length : 0), 0) / 32_000;
    console.log("streamed:", streamed, "s");
    expect(streamed).toBeGreaterThan(2);
    const kinds = events.filter((e) => e.event.startsWith("speech")).map((e) => (e.event === "speech-end" ? `${e.event} ${e.ms}` : e.event));
    console.log("speech:", kinds.join(", "));
    expect(kinds.filter((k) => k.startsWith("speech-end"))).toHaveLength(2);
    const first = events.find((e) => e.event === "speech-end") as Extract<HelperEvent, { event: "speech-end" }>;
    expect(Buffer.from(first.wav, "base64").subarray(0, 4).toString()).toBe("RIFF");
  }, 30_000);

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
});
