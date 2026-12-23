import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { LiveController } from "../src/controller.js";
import { type HelperApi, overlayExtensionPath, startHelper } from "../src/helper.js";
import { type PrivateSession, privateSessionMissing, startPrivateSession } from "../src/private-session.js";
import { makeRoutine, runRoutine } from "../src/routines.js";
import { ShowMe } from "../src/shown.js";
import { liveTools } from "../src/tools.js";
import type { RawNode } from "../src/tree.js";

// Phase 8 §13: Fry Live against real apps, in a private headless GNOME session that cannot
// reach the desktop in use. Skipped where GNOME or the Python bindings are missing (CI), or
// with FRY_SKIP_DESKTOP_TESTS=1.

const missing = process.platform === "linux" ? privateSessionMissing() : ["Linux"];
const skip = missing.length > 0 || process.env.FRY_SKIP_DESKTOP_TESTS === "1";
if (skip && process.env.FRY_SKIP_DESKTOP_TESTS !== "1") console.warn(`Fry Live desktop tests skipped: missing ${missing.join(", ")}`);

const FIXTURES = join(import.meta.dirname, "fixtures");

describe.skipIf(skip)("Fry Live in a private GNOME session", () => {
  let session: PrivateSession;
  let helper: HelperApi;
  const output = new Map<string, string>();

  const launch = (key: string, command: string, args: string[]) => {
    const child = session.launch(command, args, { output: true });
    output.set(key, "");
    child.stdout!.on("data", (b: Buffer) => output.set(key, output.get(key)! + b.toString()));
    return child;
  };

  const waitFor = async (check: () => Promise<boolean> | boolean, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  const appFor = async (title: string) => {
    let name = "";
    await waitFor(async () => {
      const found = (await helper.apps()).find((a) => a.windows.some((w) => w.title === title));
      name = found?.name ?? "";
      return name !== "";
    });
    return name;
  };

  beforeAll(async () => {
    session = await startPrivateSession({ extensions: [overlayExtensionPath()] });
    helper = await startHelper({ env: session.env });
    // The private session starts on the desktop, not the overview (start-in-overview=false).
    await helper.startInput();
    launch("gtk3", "python3", [join(FIXTURES, "gtk3_form.py")]);
    launch("gtk4", "python3", [join(FIXTURES, "gtk4_form.py")]);
    launch("zenity", "zenity", ["--forms", "--title=Fry zenity form", "--add-entry=Email", "--add-entry=Team"]);
  }, 60_000);

  afterAll(async () => {
    await helper?.stop();
    await session?.stop();
  });

  it("fills and submits a form in three apps with no model, every action in the session log (the stage A check)", async () => {
    const apps = { gtk3: await appFor("Fry GTK3 form"), gtk4: await appFor("Fry GTK4 form"), zenity: await appFor("Fry zenity form") };
    const controller = new LiveController(helper, { apps: Object.values(apps) });
    // References come from a first look, as a model would read them.
    const refs = async (app: string) => {
      const text = (await controller.look(app)).text;
      return (role: string, name: string) => {
        const m = new RegExp(`(e\\d+) ${role} "${name}"`).exec(text);
        if (!m) throw new Error(`no ${role} "${name}" in:\n${text}`);
        return m[1]!;
      };
    };
    const r3 = await refs(apps.gtk3);
    const r4 = await refs(apps.gtk4);
    const rz = await refs(apps.zenity);

    const provider = new ScriptedProvider().queue(
      {
        calls: [
          {
            name: "live_act",
            args: {
              app: apps.gtk3,
              actions: [
                { do: "set", ref: r3("text", "Name"), text: "Ada" },
                { do: "toggle", ref: r3("check box", "I agree"), on: true },
                { do: "click", ref: r3("button", "Send"), expect: { appears: { role: "label", name: "Sent: Ada agree=True" } } },
              ],
            },
          },
        ],
      },
      {
        calls: [
          {
            name: "live_act",
            args: {
              app: apps.gtk4,
              actions: [
                { do: "set", ref: r4("text", "City"), text: "Lisbon" },
                { do: "toggle", ref: r4("switch", "Newsletter"), on: true },
                { do: "click", ref: r4("button", "Submit"), expect: { appears: { name: "Submitted: Lisbon news=True" } } },
              ],
            },
          },
        ],
      },
      {
        calls: [
          {
            name: "live_act",
            args: {
              app: apps.zenity,
              actions: [
                { do: "set", ref: rz("text", "Email"), text: "ada@example.com" },
                { do: "set", ref: rz("text", "Team"), text: "Fry" },
                { do: "click", ref: rz("button", "OK") },
              ],
            },
          },
        ],
      },
      { text: "All three sent." },
    );
    const log = new EventLog(":memory:");
    const fry = Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, mode: "full", tools: liveTools(controller, { imagesAllowed: () => true }) });
    // "Send" is a review gate: asked even in full mode. The test answers as the user would.
    const asked: string[] = [];
    fry.subscribe((e) => {
      if (e.type === "permission.requested") {
        asked.push(e.request.gate ?? "");
        fry.respond(e.request.callId, { decision: "allow-once" });
      }
    });
    const t0 = performance.now();
    await fry.prompt("fill in the three forms");
    const elapsed = performance.now() - t0;

    expect(asked).toEqual([`${apps.gtk3}: button "Send" — it sends or publishes something`]);
    const results = fry.events().filter((e) => e.type === "tool.result");
    expect(results).toHaveLength(3);
    for (const r of results) expect(r.type === "tool.result" && r.isError, r.type === "tool.result" ? r.content : "").toBe(false);
    expect(results[0]?.type === "tool.result" && results[0].content).toContain('set e');
    expect(results[0]?.type === "tool.result" && results[0].content).toContain("Done 3 of 3");
    const calls = fry.events().filter((e) => e.type === "assistant.message").flatMap((e) => (e.type === "assistant.message" ? e.parts.filter((p) => p.type === "toolCall") : []));
    expect(calls.flatMap((c) => (c.type === "toolCall" ? (c.args as { actions: unknown[] }).actions : []))).toHaveLength(9);

    // The apps themselves say what they received.
    await waitFor(() => output.get("zenity")!.includes("ada@example.com"));
    expect(output.get("gtk3")).toContain("Sent: Ada agree=True");
    expect(output.get("gtk4")).toContain("Submitted: Lisbon news=True");
    expect(output.get("zenity")!.trim()).toBe("ada@example.com|Fry");
    expect(controller.state.actions).toBe(9);
    console.log(`Fry Live: 9 actions in 3 apps in ${Math.round(elapsed)} ms`);
    fry.close();
    log.close();
  }, 60_000);

  it("brings a window forward with Alt+Tab and types real keys into it", async () => {
    const app = await appFor("Fry GTK3 form");
    const controller = new LiveController(helper, { apps: "all", focusDelayMs: 500 });
    expect(await controller.focusApp(app)).toMatch(/in front/);
    const text = (await controller.look(app)).text;
    const name = /(e\d+) text "Name"/.exec(text)![1]!;
    const res = await controller.act(app, [{ do: "set", ref: name, text: "" }, { do: "type", ref: name, text: "Grace", expect: { text: { ref: name, equals: "Grace" } } }]);
    expect(res.text).toContain("Done 2 of 2");
  }, 30_000);

  it("pauses within a moment when someone else moves the pointer (takeover)", async () => {
    const app = await appFor("Fry GTK3 form");
    const controller = new LiveController(helper, { apps: [app] });
    await controller.ensureInput();
    await controller.resume();
    // A second remote-desktop session stands in for the user's own mouse. It prints the moment
    // it starts moving; the pause is timed from there.
    let pausedAt = 0;
    const off = setInterval(() => {
      if (!pausedAt && controller.state.state === "paused") pausedAt = Date.now();
    }, 5);
    const user = spawn("python3", ["-c", USER_MOVES], { env: session.env, stdio: ["ignore", "pipe", "ignore"] });
    let movedAt = 0;
    user.stdout.on("data", (b: Buffer) => {
      const m = /moving (\d+(\.\d+)?)/.exec(b.toString());
      if (m) movedAt = Math.round(Number(m[1]) * 1000);
    });
    await new Promise((r) => user.on("exit", r));
    await waitFor(() => pausedAt > 0, 3000);
    clearInterval(off);
    expect(controller.state.reason).toBe("you used the mouse or keyboard");
    const ms = pausedAt - movedAt;
    expect(ms).toBeLessThan(500);
    console.log(`Fry Live: paused ${ms} ms after the user's pointer started moving`);
    await controller.resume();
    expect(controller.state.state).toBe("live");
  }, 30_000);

  it("starts input through the desktop portal after its dialog is answered, and not again with the restore token", async () => {
    // A helper as on a desktop: without the private-session marker it must go through the portal.
    const env = { ...session.env };
    delete env.FRY_LIVE_PRIVATE_SESSION;
    const asDesktop = await startHelper({ env });
    try {
      expect((await asDesktop.hello()).backend).toBe("portal");
      const app = await appFor("Fry GTK3 form");
      const answer = async () => {
        // The user's part: turn on remote interaction and press Share in GNOME's dialog.
        const dialog = new LiveController(helper, { apps: ["xdg-desktop-portal-gnome"] });
        await waitFor(async () => (await helper.apps()).some((a) => a.name === "xdg-desktop-portal-gnome" && a.windows.length > 0));
        const text = (await dialog.look("xdg-desktop-portal-gnome")).text;
        const ref = (re: RegExp) => re.exec(text)![1]!;
        const res = await dialog.act("xdg-desktop-portal-gnome", [
          { do: "toggle", ref: ref(/(e\d+) switch "Allow Remote Interaction"/), on: true },
          { do: "click", ref: ref(/(e\d+) button "Share"/) },
        ]);
        if (!res.ok) throw new Error(`${res.text}\n---\n${text}`);
      };
      const [started] = await Promise.all([asDesktop.startInput(), answer()]);
      expect(started.restoreToken).toMatch(/\S/);
      const desktop = new LiveController(asDesktop, { apps: [app], focusDelayMs: 500 });
      await desktop.focusApp(app);
      const name = /(e\d+) text "Name"/.exec((await desktop.look(app)).text)![1]!;
      const res = await desktop.act(app, [{ do: "set", ref: name, text: "" }, { do: "type", ref: name, text: "Portal", expect: { text: { ref: name, equals: "Portal" } } }]);
      expect(res.text).toContain("Done 2 of 2");
      const look = await desktop.look(app, { pixels: true });
      expect(look.image?.mimeType).toBe("image/png");
      await asDesktop.stop();

      // With the token, the portal does not ask again.
      const again = await startHelper({ env });
      try {
        const second = await Promise.race([again.startInput(started.restoreToken), new Promise<"asked">((r) => setTimeout(() => r("asked"), 8000))]);
        expect(second).not.toBe("asked");
      } finally {
        await again.stop();
      }
    } finally {
      await asDesktop.stop();
    }
  }, 60_000);

  it("shows the next step on the screen, the bar, hotkeys, and an approval answered in the bar (stage C)", async () => {
    const app = await appFor("Fry GTK4 form");
    const answers: string[] = [];
    const controller = new LiveController(helper, { apps: [app], previewMs: 600, onAnswer: (id, d) => answers.push(`${id}:${d}`) });
    expect(await controller.init()).toEqual({ overlay: true, takeover: true });
    await controller.focusApp(app);
    const text = (await controller.look(app)).text;
    const city = /(e\d+) text "City"/.exec(text)![1]!;
    const marks = async () => JSON.parse((await helper.shell("Marks")).result as string) as { marks: { kind: string; x: number; y: number; w: number; h: number; text?: string }[]; bar: string | null; asks: { id: string; allow: number[]; deny: number[] }[] };
    const win = (await helper.shell("Windows")).windows.find((w) => w.title === "Fry GTK4 form")!;
    const batch = controller.act(app, [{ do: "set", ref: city, text: "Porto" }]);
    await new Promise((r) => setTimeout(r, 300));
    const during = await marks();
    // The outline around the window, a box on the City field inside it, and the step's label.
    expect(during.marks.find((m) => m.text)?.text).toBe('set "City" to "Porto"');
    const box = during.marks.filter((m) => m.kind === "mark")[1]!;
    const [fx, fy, fw, fh] = win.frame;
    expect(box.x).toBeGreaterThanOrEqual(fx - 4);
    expect(box.y).toBeGreaterThan(fy + 20);
    expect(box.x + box.w).toBeLessThanOrEqual(fx + fw + 4);
    expect(box.y + box.h).toBeLessThan(fy + fh);
    expect(during.bar).toBe(`Fry · live · ${app} · 0`);
    expect((await batch).ok).toBe(true);
    expect((await marks()).marks).toEqual([]);

    // Super+Alt+P from the extension's own keybinding pauses; again resumes.
    await controller.ensureInput();
    await helper.keys({ combo: "super+alt+p" });
    await waitFor(() => controller.state.state === "paused", 3000);
    expect(controller.state.reason).toBe("paused from the bar");
    expect((await marks()).bar).toBe(`Fry · paused · ${app} · 1`);
    await helper.keys({ combo: "super+alt+p" });
    await waitFor(() => controller.state.state === "live", 3000);

    // An approval in the bar, answered with the pointer.
    controller.ask("call-42", `${app}: press "Submit"`);
    let asks: Awaited<ReturnType<typeof marks>>["asks"] = [];
    await waitFor(async () => (asks = (await marks()).asks).length === 1, 3000);
    const [ax, ay, aw, ah] = asks[0]!.allow as [number, number, number, number];
    await controller.ensureInput();
    await helper.pointer({ x: ax + aw / 2, y: ay + ah / 2, button: "left" });
    await waitFor(() => answers.length === 1, 3000);
    expect(answers).toEqual(["call-42:allow"]);
    expect((await marks()).asks).toEqual([]);
  }, 30_000);

  it("shows the assistant's orb, moving, above everything and out of the way of clicks (Phase 10)", async () => {
    type Orb = { state: string; look: string; text: string; at: number[]; frames: number; clicks: boolean } | null;
    const orb = async () => (JSON.parse((await helper.shell("Marks")).result as string) as { orb: Orb }).orb;
    expect(await orb()).toBeNull();
    // The private session has animations off: the orb stands still, as someone who turned them off wants.
    await helper.shell("Orb", ['{"state":"listening"}']);
    await new Promise((r) => setTimeout(r, 300));
    const still = (await orb())!.frames;
    await new Promise((r) => setTimeout(r, 300));
    expect((await orb())!.frames).toBe(still);
    await helper.shell("Orb", ['{"state":"asleep"}']);
    await waitFor(async () => (await orb()) === null, 2000);
    const animations = (on: boolean) => execFileSync("gsettings", ["set", "org.gnome.desktop.interface", "enable-animations", String(on)], { env: session.env });
    animations(true);
    // The new setting reaches the shell a moment later.
    await helper.shell("Orb", ['{"state":"listening"}']);
    const first = (await orb())!.frames;
    await waitFor(async () => (await orb())!.frames > first + 3, 5000);
    for (const [state, text, shown] of [["listening", undefined, "Listening…"], ["working", "Working in Files", "Working in Files"], ["speaking", "It's 9:05 AM.", "It's 9:05 AM."], ["asking", undefined, "Yes or no?"]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, ...(text ? { text } : {}) })]);
      await new Promise((r) => setTimeout(r, 350));
      const before = (await orb())!;
      expect(before).toMatchObject({ state, text: shown, clicks: false });
      await new Promise((r) => setTimeout(r, 350));
      expect((await orb())!.frames, `${state} moves`).toBeGreaterThan(before.frames + 3);
    }
    // The light around the whole screen, instead of the orb: moving, and never in the way.
    for (const [state, text, shown] of [["listening", undefined, ""], ["working", "open my notes", "open my notes"], ["speaking", "Done.", "Done."], ["asking", undefined, "Yes or no?"]] as const) {
      await helper.shell("Orb", [JSON.stringify({ state, look: "glow", ...(text ? { text } : {}) })]);
      await new Promise((r) => setTimeout(r, 200));
      const before = (await orb())!;
      expect(before).toMatchObject({ state, look: "glow", text: shown, clicks: false });
      expect(before.at.slice(2).every((n) => n > 600), "as large as the screen").toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      expect((await orb())!.frames, `the light moves while ${state}`).toBeGreaterThan(before.frames + 3);
      if (process.env.FRY_TEST_OUT) writeFileSync(join(process.env.FRY_TEST_OUT, `glow-${state}.png`), Buffer.from((await helper.frame(1280, { keepOverlay: true })).png, "base64"));
    }
    // Live control ending does not take it away; going to sleep does.
    await helper.shell("Clear");
    expect(await orb()).not.toBeNull();
    await helper.shell("Orb", ['{"state":"asleep"}']);
    await waitFor(async () => (await orb()) === null, 2000);
    animations(false);
  }, 20_000);

  it("sends the assistant away with Escape, and gives the key back", async () => {
    const commands: string[] = [];
    const off = helper.onEvent((e) => e.event === "shell-command" && commands.push(e.command));
    const pressed = async (state: Record<string, unknown>) => {
      await helper.shell("Orb", [JSON.stringify(state)]);
      await new Promise((r) => setTimeout(r, 200));
      commands.length = 0;
      await helper.keys({ combo: "Escape" });
      await new Promise((r) => setTimeout(r, 300));
      return [...commands];
    };
    expect(await pressed({ state: "listening", look: "glow" })).toEqual(["dismiss"]);
    // Fry's own Escape is for the app it works in.
    expect(await pressed({ state: "working", look: "glow", esc: false })).toEqual([]);
    expect(await pressed({ state: "speaking", look: "glow" })).toEqual(["dismiss"]);
    expect(await pressed({ state: "asleep", look: "glow" })).toEqual([]);
    off();
  }, 20_000);

  it("watches the user do something once, and does it again without a model (Phase 15 §12)", async () => {
    const open = () => launch("invoices", "python3", [join(import.meta.dirname, "../evals/office.py"), "invoices"]);
    let child = open();
    const app = await appFor("Invoices");
    // The user is a second helper: its pointer and keys are as foreign to Fry as a real mouse.
    const user = await startHelper({ env: session.env });
    try {
      await user.startInput();
      const controller = new LiveController(helper, { apps: [app], previewMs: 0 });
      await controller.init();
      await user.pointer({ x: 5, y: 700 });
      const press = async (role: string, name: string) => {
        const { root } = await user.tree(app);
        const all = (n: RawNode): RawNode[] => [n, ...(n.children ?? []).flatMap(all)];
        const n = all(root).findLast((x) => x.role === role && x.name === name)!;
        const b = (await user.bounds({ app, path: n.path, role, name })) as { bounds: number[]; window?: number[] };
        const { windows } = (await user.shell("Windows")) as unknown as { windows: { title: string; frame: number[]; buffer: number[] }[] };
        const w = windows.find((x) => x.title === "Invoices")!;
        // The toolkit counts from the window with its shadow, or without it.
        const off = (r: number[]) => (b.window ? Math.abs(r[2]! - b.window[0]!) + Math.abs(r[3]! - b.window[1]!) : 0);
        const r = off(w.frame) <= off(w.buffer) && b.window ? w.frame : w.buffer;
        await user.pointer({ x: Math.round(r[0]! + b.bounds[0]! + b.bounds[2]! / 2), y: Math.round(r[1]! + b.bounds[1]! + b.bounds[3]! / 2), button: "left" });
        await new Promise((res) => setTimeout(res, 600));
      };
      const show = new ShowMe(controller, helper);
      await show.start(() => {});
      await press("check box", "Remind Invoice 103");
      await press("check box", "Remind Invoice 104");
      await press("button", "Apply");
      const shown = await show.stop();
      expect(shown.unsure).toEqual([]);
      const done = '"ticked": ["Invoice 103", "Invoice 104"]';
      await waitFor(() => output.get("invoices")!.includes(done));

      process.kill(-child.pid!);
      await waitFor(async () => !(await helper.apps()).some((a) => a.windows.some((w) => w.title === "Invoices")));
      child = open();
      await appFor("Invoices");
      const ran = await runRoutine(controller, makeRoutine({ name: "remind two" }, shown.steps), {}, { ask: async () => true });
      expect(ran.ok, ran.text).toBe(true);
      await waitFor(() => output.get("invoices")!.includes(done));
    } finally {
      await user.stop();
      process.kill(-child.pid!);
    }
  }, 40_000);

  it("takes a frame of the private screen", async () => {
    const app = await appFor("Fry GTK4 form");
    const controller = new LiveController(helper, { apps: [app] });
    const look = await controller.look(app, { pixels: true });
    expect(look.image?.mimeType).toBe("image/png");
    expect(look.image!.width).toBeLessThanOrEqual(1280);
    expect(Buffer.from(look.image!.data, "base64").subarray(1, 4).toString()).toBe("PNG");
  }, 30_000);
});

/** Moves the pointer through Mutter's API from another process: the "user". */
const USER_MOVES = `
import time, gi
from gi.repository import Gio, GLib
b = Gio.bus_get_sync(Gio.BusType.SESSION)
rd = b.call_sync("org.gnome.Mutter.RemoteDesktop", "/org/gnome/Mutter/RemoteDesktop", "org.gnome.Mutter.RemoteDesktop", "CreateSession", None, GLib.VariantType("(o)"), 0, 5000, None).unpack()[0]
b.call_sync("org.gnome.Mutter.RemoteDesktop", rd, "org.gnome.Mutter.RemoteDesktop.Session", "Start", None, None, 0, 5000, None)
time.sleep(0.3)
print("moving", time.time(), flush=True)
for i in range(5):
    b.call_sync("org.gnome.Mutter.RemoteDesktop", rd, "org.gnome.Mutter.RemoteDesktop.Session", "NotifyPointerMotionRelative", GLib.Variant("(dd)", (5.0, 3.0)), None, 0, 5000, None)
    time.sleep(0.05)
time.sleep(0.4)
b.call_sync("org.gnome.Mutter.RemoteDesktop", rd, "org.gnome.Mutter.RemoteDesktop.Session", "Stop", None, None, 0, 5000, None)
`;

describe.skipIf(skip || !existsSync("/usr/bin/nautilus"))("closing a private desktop", () => {
  it("leaves nothing running, also what an app started in a group of its own", async () => {
    const own = await startPrivateSession({});
    const run = own.env.XDG_RUNTIME_DIR!;
    const inside = () => readdirSync("/proc").filter((n) => {
      try {
        return /^\d+$/.test(n) && readFileSync(`/proc/${n}/environ`, "utf8").includes(run);
      } catch {
        return false;
      }
    }).length;
    own.launch("nautilus", ["--new-window"]);
    await new Promise((r) => setTimeout(r, 4000));
    expect(inside()).toBeGreaterThan(10);
    await own.stop();
    await new Promise((r) => setTimeout(r, 300));
    expect(inside()).toBe(0);
    expect(existsSync(own.root)).toBe(false);
  }, 40_000);
});
