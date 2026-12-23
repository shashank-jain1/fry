import { describe, expect, it } from "vitest";
import { type HelperEvent, LiveController, makeRoutine, routineText, runRoutine, ShowMe } from "../src/index.js";
import { FakeHelper, mailApp } from "./fake-helper.js";

// "Watch me" (Phase 15 §7): what the user does is kept as steps, by what they used and not by keys.

class Watched extends FakeHelper {
  recording = false;
  async record(on: boolean) {
    this.recording = on;
    return { ok: true, keys: true };
  }
}

const click = (app: string, chain: { role: string; name: string; path?: number[]; password?: boolean }[], more: Partial<Extract<HelperEvent, { event: "user-click" }>> = {}): HelperEvent => ({ event: "user-click", app, window: "", button: "left", x: 40, y: 30, chain, ...more });
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));

async function watching(apps = [mailApp()]) {
  const helper = new Watched(apps);
  helper.overlay = true;
  const controller = new LiveController(helper, { apps: "all", previewMs: 0, working: () => false });
  await controller.init();
  let done = 0;
  const show = new ShowMe(controller, helper);
  await show.start(() => done++);
  const control = (name: string) => helper.apps_[0]!.controls.find((c) => c.name === name)!;
  /** What the app would do itself: the fake driver only reports. */
  const press = async (e: HelperEvent, does: () => void = () => {}) => {
    does();
    helper.emit(e);
    await pause();
  };
  return { helper, controller, show, control, press, done: () => done };
}

describe("Watch me", () => {
  it("keeps fields, check boxes and buttons, and does them again", async () => {
    const t = await watching();
    expect(t.helper.recording).toBe(true);
    const to = t.helper.apps_[0]!.controls[0]!;
    await t.press(click("geary", [{ role: to.role, name: to.name, path: [0, 0, 0] }]), () => (to.states = ["sensitive", "focused"]));
    to.text = "mia@example.com";
    const box = t.control("Request receipt");
    await t.press(click("geary", [{ role: "check box", name: "Request receipt", path: [0, 0, 2] }]), () => (box.states = ["sensitive", "checked"]));
    await t.press({ event: "user-key", keys: "ctrl+s" });
    const shown = await t.show.stop();
    expect(t.helper.recording).toBe(false);
    expect(shown.steps.map((s) => s.step)).toEqual([
      { do: "set", find: { role: "text", name: "To" }, text: "mia@example.com" },
      { do: "toggle", find: { role: "check box", name: "Request receipt" }, on: true },
      { do: "key", keys: "ctrl+s" },
    ]);
    expect(shown.texts).toEqual([{ field: "To", text: "mia@example.com" }]);
    expect(shown.unsure).toEqual([]);
    const routine = makeRoutine({ name: "write", values: { to: "mia@example.com" } }, shown.steps);
    expect(routine.needs).toEqual(["to"]);
    to.text = "";
    box.states = ["sensitive"];
    expect((await runRoutine(t.controller, routine, { to: "ada@example.com" }, { ask: async () => true })).ok).toBe(true);
    expect([to.text, box.states]).toEqual(["ada@example.com", ["sensitive", "checked"]]);
  });

  it("goes through a menu as one step, and drops one that led nowhere", async () => {
    const t = await watching();
    const bar = { role: "menu bar", name: "" };
    await t.press(click("geary", [{ role: "menu", name: "File" }, bar]));
    await t.press(click("geary", [{ role: "menu", name: "Export" }, { role: "menu", name: "File" }, bar]));
    await t.press(click("geary", [{ role: "menu item", name: "PDF" }, { role: "menu", name: "Export" }, { role: "menu", name: "File" }, bar]));
    await t.press(click("geary", [{ role: "menu", name: "Edit" }, bar]));
    expect((await t.show.stop()).steps).toEqual([{ app: "geary", step: { do: "menu", path: "File > Export > PDF" } }]);
  });

  it("keeps no password, says what it could not make out, and leaves the terminal out", async () => {
    const mail = mailApp();
    mail.controls.push({ role: "password text", name: "Password", password: true, editable: true, states: ["sensitive"] });
    const t = await watching([mail, { name: "ptyxis", title: "Terminal", controls: [{ role: "push button", name: "New tab" }] }]);
    await t.press(click("geary", [{ role: "password text", name: "", password: true }]));
    await t.press(click("geary", [{ role: "push button", name: "Send", path: [0, 0, 3] }], { button: "right" }));
    await t.press(click("geary", [{ role: "panel", name: "" }]));
    await t.press(click("gnome-shell", [{ role: "push button", name: "Activities" }]));
    await t.press(click("ptyxis", [{ role: "push button", name: "New tab", path: [0, 0, 0] }]));
    const shown = await t.show.stop("ptyxis");
    expect(shown.steps).toEqual([]);
    expect(shown.unsure).toHaveLength(3);
    expect(shown.unsure[0]).toContain("never keeps or types a password");
    expect(shown.unsure[1]).toContain('a right click on "Send"');
    expect(shown.unsure[2]).toContain("without a name");
  });

  it("does nothing itself meanwhile, is not paused by the user, and ends with Done in the mark", async () => {
    const t = await watching();
    await expect(t.controller.look("geary")).rejects.toThrow("showing you how");
    t.helper.emit({ event: "user-input", idleMs: 0 });
    expect(t.controller.state.state).not.toBe("paused");
    expect(t.helper.shellCalls.filter((c) => c.method === "Status").at(-1)!.args[0]).toContain("watching");
    t.helper.emit({ event: "shell-command", command: "stop" });
    expect([t.done(), t.controller.state.state]).toEqual([1, "live"]);
    await t.show.stop();
    expect((await t.controller.look("geary")).text).toContain("geary");
  });

  it("does not see an app that is closed to Fry", async () => {
    const helper = new Watched([mailApp(), { name: "KeePassXC", title: "Passwords", controls: [{ role: "push button", name: "Copy" }] }]);
    const controller = new LiveController(helper, { apps: "all", previewMs: 0, working: () => false });
    await controller.init();
    const show = new ShowMe(controller, helper);
    await show.start(() => {});
    helper.emit(click("KeePassXC", [{ role: "push button", name: "Copy", path: [0, 0, 0] }]));
    helper.emit(click("KeePassXC", [{ role: "push button", name: "Copy", path: [0, 0, 0] }]));
    const shown = await show.stop();
    expect(shown.steps).toEqual([]);
    expect(shown.unsure).toHaveLength(1);
    expect(helper.calls.some((c) => c.method === "tree" && (c.params as { name: string }).name === "KeePassXC")).toBe(false);
  });

  it("is a text that can be read before it is kept", async () => {
    const t = await watching();
    await t.press(click("geary", [{ role: "push button", name: "Send", path: [0, 0, 3] }]));
    expect(routineText(makeRoutine({ name: "x" }, (await t.show.stop()).steps))).toContain('press button "Send"');
  });
});
