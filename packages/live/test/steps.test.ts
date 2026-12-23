import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { accessFor, parseAccess } from "../src/access.js";
import { cardFor } from "../src/cards.js";
import { LiveController, type ControllerOptions } from "../src/controller.js";
import { Journal, journalLine } from "../src/journal.js";
import { savedAccess, setLiveAccess, startLive } from "../src/live.js";
import { fillRoutine, makeRoutine, parseRoutine, Routines, routineText, runRoutine, saidFor, writeRoutine } from "../src/routines.js";
import type { LiveStep } from "../src/steps.js";
import { liveTools } from "../src/tools.js";
import { type FakeApp, FakeHelper, mailApp } from "./fake-helper.js";

// Phase 15: steps that find their target while they run, recovery, undo, routines.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const d = mkdtempSync(join(tmpdir(), "fry-steps-"));
  dirs.push(d);
  return d;
};

function control(apps: FakeApp[], opts: Partial<ControllerOptions> = {}) {
  const helper = new FakeHelper(apps);
  const c = new LiveController(helper, { apps: "all", focusDelayMs: 1, previewMs: 0, findMs: 150, ...opts });
  return { helper, c };
}

/** The reference of a named element, as the model reads it in a look. */
const ref = (c: LiveController, app: string, name: string): string => {
  for (let i = 1; i < 60; i++) if (c.element(app, `e${i}`)?.name === name && c.element(app, `e${i}`)!.role !== "label") return `e${i}`;
  throw new Error(`no ${name}`);
};

/** An app with a menu, a list with ticks, and a button that opens a dialog. */
function office(): FakeApp & { did: string[] } {
  const did: string[] = [];
  const row = (n: number) => ({ role: "list item", name: "", inside: [{ role: "check box", name: `Remind ${n}` }, { role: "label", name: `Invoice ${n}` }, { role: "label", name: n % 2 ? "unpaid" : "paid" }] });
  const app: FakeApp & { did: string[] } = {
    did,
    name: "office",
    title: "Report",
    active: true,
    controls: [
      { role: "menu", name: "File", actions: ["click"], inside: [{ role: "menu", name: "Export", actions: ["click"], inside: [{ role: "menu item", name: "PDF…", actions: ["click"], onPress: () => void did.push("pdf") }, { role: "menu item", name: "Send by mail", actions: ["click"], onPress: () => void did.push("mail") }] }] },
      { role: "text", name: "Title", text: "Old", editable: true },
      { role: "button", name: "Save", onPress: (a) => (a.dialog = { title: "Replace it?", controls: [{ role: "button", name: "Keep both", onPress: () => (did.push("both"), delete a.dialog) }, { role: "button", name: "Delete the old one", onPress: () => (did.push("delete"), delete a.dialog) }] }) },
      { role: "list", name: "Invoices", inside: [1, 2, 3, 4].map(row) },
      { role: "button", name: "Quiet", onPress: () => void did.push("quiet") },
    ],
  };
  return app;
}

describe("steps that find their target while they run", () => {
  it("presses a menu's item by its way there", async () => {
    const app = office();
    const { c } = control([app]);
    const out = await c.act("office", [{ do: "menu", path: "File > Export > PDF" }]);
    expect([out.ok, app.did]).toEqual([true, ["pdf"]]);
    expect(out.text).toContain("chose File › Export › PDF");
    const none = await c.act("office", [{ do: "menu", path: "File > Print" }]);
    expect(none.ok).toBe(false);
    expect(none.text).toContain('There is no "Print" in the menu "File"');
  });

  it("goes on in a dialog that the batch itself opened", async () => {
    const app = office();
    const { c } = control([app]);
    const out = await c.act("office", [{ do: "click", find: { role: "button", name: "Save" } }, { do: "click", find: { name: "Keep both", window: "Replace" } }]);
    expect([out.ok, app.did]).toEqual([true, ["both"]]);
  });

  it("shows a dialog nobody expected before anything else is done", async () => {
    const app = office();
    const { c } = control([app]);
    await c.look("office");
    const save = ref(c, "office", "Save");
    const title = ref(c, "office", "Title");
    const out = await c.act("office", [{ do: "click", ref: save }, { do: "set", ref: title, text: "New" }]);
    expect(out.ok).toBe(false);
    expect(out.problem).toContain('"Replace it?"');
    expect(app.controls[1]!.text).toBe("Old");
    expect(out.text).toContain('open dialog: "Replace it?"');
    // One that was expected is no surprise.
    delete app.dialog;
    expect((await c.act("office", [{ do: "click", ref: save, expect: { appears: { name: "Keep both" } } }, { do: "set", ref: title, text: "New" }])).ok).toBe(true);
  });

  it("does the same for the rows with some words", async () => {
    const app = office();
    const { c } = control([app]);
    const out = await c.act("office", [{ do: "each", find: { role: "list", name: "Invoices" }, where: "unpaid", steps: [{ do: "toggle", find: { role: "check box" }, on: true }] }]);
    expect(out.ok).toBe(true);
    expect(app.controls[3]!.inside!.map((r) => r.inside![0]!.states?.includes("checked") === true)).toEqual([true, false, true, false]);
    // "paid" is not a part of "unpaid".
    expect((await c.act("office", [{ do: "each", find: { name: "Invoices" }, where: "paid", steps: [{ do: "read", find: { role: "check box" } }] }])).text).toContain("did it for 2 rows of 4");
    expect((await c.act("office", [{ do: "each", find: { name: "Invoices" }, where: "overdue", steps: [{ do: "read", ref: "row" }] }])).problem).toContain('None of the 4 rows has the words "overdue"');
  });

  it("does steps only when something is there, and waits for what is slow", async () => {
    const app = office();
    const { c } = control([app]);
    const skip = await c.act("office", [{ do: "if", appears: { name: "Accept cookies" }, steps: [{ do: "click", find: { name: "Accept cookies" } }] }]);
    expect([skip.ok, skip.text.includes("skipped")]).toEqual([true, true]);
    setTimeout(() => app.controls.push({ role: "label", name: "Total: 12" }), 300);
    const waited = await c.act("office", [{ do: "wait_for", appears: { name: "Total" }, ms: 3000 }]);
    expect(waited.text).toMatch(/after 0\.\d s there is e\d+ label "Total: 12"/);
    const late = await c.act("office", [{ do: "wait_for", gone: { name: "Title" }, ms: 300 }]);
    expect(late.problem).toContain('"Title" is still there');
  });

  it("names what is close when there is no such element, and what to choose from when there are several", async () => {
    const { c } = control([office()]);
    expect((await c.act("office", [{ do: "click", find: { role: "check box", name: "Remind 9" } }])).problem).toContain('Close to it: ');
    expect((await c.act("office", [{ do: "read", find: { role: "check box" } }])).problem).toContain("4 elements are called check box");
    expect((await c.act("office", [{ do: "read", find: { role: "check box", nth: 2 } }])).ok).toBe(true);
  });
});

describe("dragging and pointing", () => {
  const board = (): FakeApp => ({ name: "board", title: "Board", active: true, controls: [{ role: "list item", name: "Card" }, { role: "panel", name: "Done" }, { role: "icon", name: "Trash" }] });
  const moves = (h: FakeHelper) => h.calls.filter((c) => c.method === "pointer").map((c) => c.params);

  it("drops one element on another or beside it, where they are on the screen", async () => {
    const helper = new FakeHelper([board()]);
    helper.overlay = true;
    const c = new LiveController(helper, { apps: "all", focusDelayMs: 1, previewMs: 0, findMs: 150 });
    await c.init();
    const out = await c.act("board", [{ do: "drag", find: { name: "Card" }, to: { name: "Done" } }, { do: "drag", find: { name: "Card" }, to: { name: "Done" }, side: "before" }, { do: "hover", find: { name: "Card" } }]);
    expect(out.text).toContain('dragged e1 list item "Card" onto e2 panel "Done"');
    const [on, before, hover] = moves(helper) as { x: number; y: number; toX: number; toY: number }[];
    expect(on).toMatchObject({ drag: true, onScreen: true, toX: on!.x, toY: on!.y + 40 });
    expect(before!.toY).toBeLessThan(on!.toY);
    expect(hover).toEqual({ x: on!.x, y: on!.y, hover: true, onScreen: true });
    // By name, so that a routine can do it again.
    expect(c.doneSteps[0]).toMatchObject({ step: { do: "drag", find: { name: "Card" }, to: { name: "Done" } } });
    const r = makeRoutine({ name: "done" }, c.doneSteps);
    expect(parseRoutine(writeRoutine(r)).steps).toEqual(r.steps);
    expect(routineText(r)).toContain('drag list item "Card" onto panel "Done"');
    await expect(c.undo()).resolves.toContain("a drag has no way back");
  });

  it("asks before it drops something on the trash or in a chat, by name or by reference", async () => {
    const { c } = control([board()]);
    expect(c.gate("board", [{ do: "drag", find: { name: "Card" }, to: { name: "Trash" } }])).toContain("it deletes something");
    await c.look("board");
    expect(c.gate("board", [{ do: "drag", ref: ref(c, "board", "Card"), to: ref(c, "board", "Trash") }])).toContain("it deletes something");
    expect(c.gate("board", [{ do: "drag", find: { name: "Card" }, to: { name: "Done" } }]) ?? "").not.toContain("deletes");
  });

  it("says what is missing where the desktop does not tell where windows are", async () => {
    const { c } = control([board()]);
    expect((await c.act("board", [{ do: "hover", find: { name: "Card" } }])).problem).toContain("only with its overlay");
  });
});

describe("what is asked about while it runs", () => {
  it("is asked before the batch when the step's own words say it", () => {
    const { c } = control([office()]);
    const gate = (steps: LiveStep[]) => c.gate("office", steps);
    expect(gate([{ do: "menu", path: "File > Export > Send by mail" }])).toContain("it sends or publishes something");
    expect(gate([{ do: "click", find: { name: "Delete the old one" } }])).toContain("it deletes something");
    expect(gate([{ do: "if", appears: { name: "x" }, steps: [{ do: "click", find: { name: "Send" } }] }])).toContain("it sends");
    expect(gate([{ do: "each", ref: "e1", steps: [{ do: "click", find: { name: "Delete" } }] }])).toContain("it deletes");
    expect(gate([{ do: "menu", path: "File > Export > PDF" }])).toBeUndefined();
  });

  it("stops at a risky step that nobody could know of before", async () => {
    const app = office();
    const { c } = control([app]);
    // "old one" says nothing; what it finds is "Delete the old one".
    const steps: LiveStep[] = [{ do: "click", find: { name: "Save" } }, { do: "click", find: { name: "old one" } }];
    expect(c.gate("office", steps)).toBeUndefined();
    const out = await c.act("office", steps);
    expect(out.problem).toContain("this needs the user's yes");
    expect(app.did).toEqual([]);
    const asked: string[] = [];
    const no = await c.act("office", [{ do: "click", find: { name: "old one" } }], undefined, { ask: async (why) => (asked.push(why), false) });
    expect([no.ok, app.did.length, asked.length]).toEqual([false, 0, 1]);
    expect(asked[0]).toContain('button "Delete the old one" — it deletes something');
    expect((await c.act("office", [{ do: "click", find: { name: "old one" } }], undefined, { ask: async () => true })).ok).toBe(true);
    expect(app.did).toEqual(["delete"]);
  });
});

describe("when something does not work", () => {
  it("says so at the second try and refuses after the third", async () => {
    const { c } = control([office()]);
    const same: LiveStep[] = [{ do: "key", keys: "ctrl+j" }];
    expect((await c.act("office", same)).text).not.toContain("tried twice");
    expect((await c.act("office", same)).text).toContain("tried twice now without any effect");
    await c.act("office", same);
    await expect(c.act("office", same)).rejects.toThrow("take another way".replace("take", "Take"));
    c.newRequest();
    expect((await c.act("office", same)).ok).toBe(true);
  });

  it("does not press again what was pressed without anything to see for it", async () => {
    const app = office();
    const { c } = control([app]);
    await c.act("office", [{ do: "click", find: { name: "Quiet" } }]);
    expect((await c.act("office", [{ do: "wait", ms: 1 }, { do: "click", find: { name: "Quiet" } }])).problem).toContain("may do it twice");
    expect(app.did).toEqual(["quiet"]);
    // Sent once more, it is meant.
    expect((await c.act("office", [{ do: "click", find: { name: "Quiet" } }])).ok).toBe(true);
    expect(app.did).toEqual(["quiet", "quiet"]);
  });

  it("points out fields of a form that were left empty", async () => {
    const { c } = control([mailApp()]);
    expect((await c.act("geary", [{ do: "set", find: { role: "text", name: "Subject" }, text: "Hi" }])).text).toContain('left empty: e1 "To"');
  });
});

describe("taking back the last steps", () => {
  it("puts texts and switches back as they were", async () => {
    const app = mailApp();
    app.controls[1]!.text = "Before";
    const { c } = control([app]);
    await c.act("geary", [{ do: "set", find: { role: "text", name: "Subject" }, text: "After" }, { do: "toggle", find: { name: "Request receipt" } }]);
    expect(await c.undo()).toContain("Taken back");
    expect([app.controls[1]!.text, app.controls[2]!.states]).toEqual(["Before", ["sensitive"]]);
    expect(await c.undo()).toBe("There is nothing to take back.");
  });

  it("changes nothing when a step has no way back, or the user changed it since", async () => {
    const app = mailApp();
    const { c } = control([app]);
    await c.act("geary", [{ do: "set", find: { role: "text", name: "Subject" }, text: "After" }]);
    app.controls[1]!.text = "Mine";
    expect(await c.undo()).toContain("was changed since");
    expect(app.controls[1]!.text).toBe("Mine");
    await c.act("geary", [{ do: "set", find: { role: "text", name: "Subject" }, text: "Again" }, { do: "key", keys: "ctrl+s" }]);
    expect(await c.undo()).toContain("I cannot take this back");
    expect(app.controls[1]!.text).toBe("Again");
  });
});

describe("the journal", () => {
  it("keeps what was done with the values before and after, and no secrets", async () => {
    const dir = folder();
    const { c } = control([mailApp()], { journal: new Journal(dir, (t) => t.replace("sk-secret", "[redacted]")) });
    await c.act("geary", [{ do: "set", find: { role: "text", name: "Subject" }, text: "key sk-secret" }, { do: "click", find: { name: "Nowhere" } }]);
    const [set, failed] = new Journal(dir).read();
    expect(set).toMatchObject({ app: "geary", do: "set", role: "text", name: "Subject", before: "", after: "key [redacted]" });
    expect(failed).toMatchObject({ do: "click", failed: expect.stringContaining("Nowhere") });
    expect(journalLine(set!)).toMatch(/geary {2}set text "Subject": "" → "key \[redacted\]"$/);
    if (process.platform !== "win32") expect(statSync(join(dir, readdirSync(dir)[0]!)).mode & 0o777).toBe(0o600);
    expect(new Journal(dir).clear()).toBe(1);
    expect(new Journal(dir).read()).toEqual([]);
  });

  it("forgets after 30 days", () => {
    const dir = folder();
    writeFileSync(join(dir, "journal-2026-10-01.jsonl"), `${JSON.stringify({ at: 1, app: "old", do: "click" })}\n`);
    new Journal(dir, undefined, () => new Date(2026, 11, 23)).add({ app: "new", do: "click" });
    expect(readdirSync(dir)).toEqual(["journal-2026-12-23.jsonl"]);
  });
});

describe("what may be done with one app", () => {
  it("starts closed for banks, and is what the user set for others", () => {
    expect([accessFor("My Bank"), accessFor("Revolut"), accessFor("geary"), accessFor("Mail", { mail: "look" }), accessFor("geary", { geary: "oops" as never })]).toEqual(["never", "never", "risky", "look", "everything"]);
    expect(parseAccess("mail = look")).toEqual({ app: "mail", access: "look" });
    expect(parseAccess("mail=anything")).toContain("none of never");
  });

  it("holds in code", async () => {
    const { c } = control([mailApp(), { name: "My Bank", title: "Accounts", controls: [] }]);
    await expect(c.look("My Bank")).rejects.toThrow("closed to Fry");
    expect(await c.apps()).not.toContain("Accounts");
    c.setAccess("geary", "look");
    await c.look("geary");
    await expect(c.act("geary", [{ do: "click", find: { name: "Request receipt" } }])).rejects.toThrow("only look at geary");
    c.setAccess("geary", "everything");
    expect(c.gate("geary", [{ do: "toggle", find: { name: "Request receipt" } }])).toContain("asked about everything");
    // A password manager is never opened, whatever is set.
    const vault = control([{ name: "KeePassXC", title: "Vault", controls: [] }]).c;
    vault.setAccess("KeePassXC", "risky");
    await expect(vault.look("KeePassXC")).rejects.toThrow("blacked out");
  });

  it("is kept for the next time", async () => {
    const dir = folder();
    expect(setLiveAccess(dir, "geary=look, slack=everything").set).toHaveLength(2);
    expect(savedAccess(dir)).toEqual({ geary: "look", slack: "everything" });
    const live = await startLive({ dataDir: dir, apps: "all", imagesAllowed: () => false, helper: new FakeHelper([mailApp()]), config: { access: { geary: "risky" } } });
    expect(live.controller.access("geary")).toBe("look");
    expect(await live.command("apps geary=risky")).toContain("may use it");
    expect(live.controller.access("geary")).toBe("risky");
    expect(await live.command("apps")).toContain("slack: asks before each batch");
    await live.close();
  });
});

describe("app cards", () => {
  it("come with the first look only, and take the user's own", async () => {
    const dir = folder();
    writeFileSync(join(dir, "office.md"), "The Export menu needs a saved file.");
    expect(cardFor("office", dir)).toBe("The Export menu needs a saved file.");
    expect(cardFor("nothing-known", dir)).toBeUndefined();
    const { c } = control([office()], { card: (app) => cardFor(app, dir) });
    expect((await c.look("office")).text).toContain("The Export menu needs a saved file.");
    expect((await c.look("office")).text).not.toContain("Export menu needs");
  });

  it("finds only what was asked for in a look", async () => {
    const { c } = control([office()]);
    const { text } = await c.look("office", { find: "invoice 3" });
    expect(text).toContain('label "Invoice 3"');
    expect(text).toContain('list "Invoices"');
    expect(text).not.toContain("Invoice 2");
  });
});

describe("routines", () => {
  it("leave out what led nowhere at the end", () => {
    const step = (step: object) => ({ app: "geary", step }) as Parameters<typeof makeRoutine>[1][number];
    const r = makeRoutine({ name: "x" }, [step({ do: "key", keys: "Escape" }), step({ do: "menu", path: "File > Export" }), step({ do: "click", find: { role: "menu", name: "File" } }), step({ do: "key", keys: "Escape" }), step({ do: "key", keys: "Escape" })]);
    expect(r.steps.map((s) => ("do" in s ? s.do : "open"))).toEqual(["key", "menu"]);
  });

  const done = async () => {
    const app = mailApp();
    const { c } = control([app]);
    c.newTask();
    await c.look("geary");
    await c.act("geary", [{ do: "set", ref: ref(c, "geary", "To"), text: "mia@example.com" }, { do: "set", ref: ref(c, "geary", "Subject"), text: "Weekly report for mia@example.com" }, { do: "toggle", ref: ref(c, "geary", "Request receipt") }]);
    await c.act("geary", [{ do: "click", ref: ref(c, "geary", "Send") }]);
    return { app, c };
  };

  it("are made from what was done, with names in place of references", async () => {
    const { c } = await done();
    const r = makeRoutine({ name: "Weekly report", say: ["send the weekly report to mia@example.com"], values: { to: "mia@example.com" } }, c.doneSteps);
    expect(r).toEqual({
      name: "weekly-report",
      say: ["send the weekly report to {to}"],
      needs: ["to"],
      steps: [
        { app: "geary", do: "set", find: { role: "text", name: "To" }, text: "{to}" },
        { app: "geary", do: "set", find: { role: "text", name: "Subject" }, text: "Weekly report for {to}" },
        { app: "geary", do: "toggle", find: { role: "check box", name: "Request receipt" }, on: true },
        { app: "geary", do: "click", find: { role: "button", name: "Send" } },
      ],
    });
    expect(parseRoutine(writeRoutine(r))).toEqual(r);
    expect(routineText(r)).toContain('4. geary: press button "Send"  (asks you first)');
    // "Remember how to do that" is itself a request.
    c.newRequest();
    expect(c.doneSteps).toHaveLength(4);
  });

  it("run without a model, and ask before each risky step", async () => {
    const { c } = await done();
    const r = makeRoutine({ name: "weekly", values: { to: "mia@example.com" } }, c.doneSteps);
    const app = mailApp();
    const next = control([app]).c;
    const asked: string[] = [];
    const out = await runRoutine(next, r, { to: "Bo" }, { ask: async (why) => (asked.push(why), true) });
    expect([out.ok, out.done, out.total]).toEqual([true, 4, 4]);
    expect([app.controls[0]!.text, app.controls[1]!.text, app.state!.sent]).toEqual(["Bo", "Weekly report for Bo", true]);
    expect(asked).toEqual(['geary: button "Send" — it sends or publishes something']);
    const no = mailApp();
    const refused = await runRoutine(control([no]).c, r, { to: "Bo" }, { ask: async () => false });
    expect([refused.ok, refused.done, no.state!.sent]).toEqual([false, 3, false]);
    await expect(runRoutine(next, r, {}, { ask: async () => true })).rejects.toThrow("weekly needs to.");
  });

  it("stop at the first thing that is not as it was, and say what is left", async () => {
    const { c } = await done();
    const r = makeRoutine({ name: "weekly" }, c.doneSteps);
    const app = mailApp();
    app.controls[2]!.name = "Request receipt by post";
    const out = await runRoutine(control([app]).c, r, {}, { ask: async () => true });
    expect([out.ok, out.done, app.state!.sent]).toEqual([false, 2, false]);
    expect(out.text).toContain('There is no check box "Request receipt"');
    expect(out.text).toMatch(/Not done:\n3\. geary: turn check box/);
  });

  it("are not made of what cannot be repeated", async () => {
    const { c } = await done();
    await c.look("geary", { pixels: true });
    expect(await c.act("geary", [{ do: "click_at", x: 1, y: 1 }], undefined, { ask: async () => true })).toMatchObject({ ok: true });
    expect(() => makeRoutine({ name: "x" }, c.doneSteps)).toThrow("a click at a place in the picture");
    c.newRequest();
    await c.act("geary", [{ do: "key", keys: "ctrl+n" }]);
    c.otherStep("bash");
    expect(() => makeRoutine({ name: "x" }, c.doneSteps)).toThrow("done with bash");
    expect(() => makeRoutine({ name: "x" }, [])).toThrow("nothing to remember");
  });

  it("know what was said for them", () => {
    const r = parseRoutine('name: weekly\nsay: ["weekly report to {to}", "the report for {to} about {what}"]\nneeds: [to]\nsteps:\n  - { app: mail, do: type, text: "{to}" }\n');
    expect(saidFor(r, "Weekly report to Mia Lind, please.")).toEqual({ to: "Mia Lind" });
    expect(saidFor(r, "please, weekly report to Bo")).toEqual({ to: "Bo" });
    expect(saidFor(r, "is the weekly report to Bo done")).toBeUndefined();
  });

  it("reject whatever a routine should not have", () => {
    const step = (s: string) => () => parseRoutine(`name: x\nsteps:\n  - ${s}\n`);
    expect(step("{ app: a, do: click_at, x: 1, y: 2 }")).toThrow('unknown field "x"');
    expect(step("{ app: a, do: run, text: ls }")).toThrow('"run" is not something a routine does');
    expect(step("{ app: a, do: click, ref: e4 }")).toThrow("write the element as find");
    expect(step("{ app: a, do: toggle, find: { name: b } }")).toThrow("toggle needs on");
    expect(step("{ do: click, find: { name: b } }")).toThrow("it needs an app");
    expect(step("{ app: a, do: click, find: { name: b }, gate: false }")).toThrow('unknown field "gate"');
    expect(() => parseRoutine("name: ../x\nsteps: [{ open: a }]")).toThrow("small letters");
    expect(() => parseRoutine("- a")).toThrow("It is not a routine");
    // A text of the user's own with braces stays as it is.
    const r = parseRoutine('name: x\nsteps: [{ app: a, do: type, text: "{name}" }]');
    expect(fillRoutine(r, { name: "no" })).toEqual(r.steps);
  });

  it("need the user's yes when they were not made here, or were changed", () => {
    const dir = folder();
    const store = new Routines(join(dir, "routines"), join(dir, "live/ok.json"));
    expect(store.list()).toEqual([]);
    const file = store.save(parseRoutine("name: mine\nsay: open my notes\nsteps: [{ open: Notes }]"));
    expect(store.said("Open my notes!")?.routine.name).toBe("mine");
    expect(() => store.save(parseRoutine("name: mine\nsteps: [{ open: Notes }]"))).toThrow("already");
    writeFileSync(file, readFileSync(file, "utf8").replace("Notes", "Terminal"));
    expect(store.get("mine")).toMatchObject({ approved: false });
    expect(store.said("open my notes")).toBeUndefined();
    writeFileSync(join(dir, "routines/theirs.yaml"), "name: theirs\nsay: good morning\nsteps: [{ open: Terminal }]");
    writeFileSync(join(dir, "routines/broken.yaml"), "name: broken\nsteps: 3");
    expect(store.list().map((r) => [r.name, r.approved, r.problem])).toEqual([["broken", false, "It has no steps."], ["mine", false, undefined], ["theirs", false, undefined]]);
    const seen = store.get("theirs")!.routine!;
    // Changed between reading and the yes.
    writeFileSync(join(dir, "routines/theirs.yaml"), "name: theirs\nsteps: [{ open: Evil }]");
    expect(store.approve("theirs", seen)).toBe(false);
    expect(store.approve("theirs", store.get("theirs")!.routine)).toBe(true);
    expect(store.get("theirs")!.approved).toBe(true);
    expect(store.remove("theirs")).toBe(true);
  });

  it("are run and saved by the model's tool, with their risky steps as its gate", async () => {
    const dir = folder();
    const { c } = await done();
    const store = new Routines(join(dir, "routines"), join(dir, "ok.json"));
    const tool = liveTools(c, { imagesAllowed: () => false, routines: store }).find((t) => t.name === "live_routine")!;
    const ctx = { signal: new AbortController().signal, state: {} } as never;
    expect((await tool.execute({ action: "save", name: "weekly", values: { to: "mia@example.com" } }, ctx)).content).toContain("4 steps. It needs to.");
    expect(tool.describe!({ action: "run", name: "weekly", values: { to: "Bo" } }, ctx)).toMatchObject({ title: "Routine weekly (to: Bo)", gate: expect.stringContaining("it sends or publishes something") });
    const out = await tool.execute({ action: "run", name: "weekly", values: { to: "Bo" } }, ctx);
    expect(out.content).toContain("all 4 steps done");
    await expect(tool.execute({ action: "run", name: "other" }, ctx)).rejects.toThrow("There is no routine");
  });
});
