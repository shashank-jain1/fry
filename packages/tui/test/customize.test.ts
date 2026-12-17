/** Phase 6 §5: themes, key bindings and the scriptable status line. */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type ModelInfo, Session, type SessionEvent, type SessionOptions } from "@fry/core";
import { PiProvider } from "@fry/providers";
import { colorToRgb, foregroundAnsi, getKeybindings, getTerminalColorMode, parseColor } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import {
  ChatApp,
  type ChatAppOptions,
  loadThemes,
  PALETTE,
  pickTheme,
  resolveKeybindings,
  sanitizeStatusLine,
  StatusLineRunner,
  Theme,
} from "../src/index.js";
import { CaptureTerminal } from "./capture-terminal.js";

const DOWN = "\x1b[B";
const ESC = "\x1b";
const ENTER = "\r";
const SHIFT_TAB = "\x1b[Z";

function setup(app: Partial<ChatAppOptions> = {}, opts: { tokensPerSecond?: number; columns?: number; rows?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fry-custom-"));
  const provider = new PiProvider({ version: "test", demoTokensPerSecond: opts.tokensPerSecond ?? 4_000 });
  const log = new EventLog(":memory:");
  const base: Omit<SessionOptions, "model"> = { log, provider, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }) };
  const model = provider.resolveModel("demo")!;
  const session = Session.create({ ...base, model });
  const terminal = new CaptureTerminal(opts.columns ?? 100, opts.rows ?? 40);
  const chat = new ChatApp({
    terminal,
    session,
    provider,
    log,
    version: "test",
    cwd: dir,
    theme: new Theme(PALETTE, "truecolor"),
    newSession: (m: ModelInfo) => Session.create({ ...base, model: m }),
    openSession: (id: string, m: ModelInfo) => Session.resume(id, { ...base, model: m }),
    ...app,
  });
  return { app: chat, session, terminal, dir };
}

async function settle(terminal: CaptureTerminal, ms = 60): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  await terminal.flush();
}

const idle = (session: Session) =>
  new Promise<void>((resolve) => {
    const off = session.subscribe((e: SessionEvent) => {
      if (e.type === "turn.idle") {
        off();
        resolve();
      }
    });
  });

/** Wait until the screen shows some text, or fail after `ms`. */
async function waitFor(terminal: CaptureTerminal, text: string | RegExp, ms = 3000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    await settle(terminal, 30);
    const screen = terminal.lines().join("\n");
    if (typeof text === "string" ? screen.includes(text) : text.test(screen)) return screen;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${String(text)}. Screen:\n${screen}`);
  }
}

const fg = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`;
};
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

describe("themes", () => {
  it("/theme previews each theme as the selection moves, restores on esc and saves on enter", async () => {
    const saved: string[] = [];
    const theme = new Theme(PALETTE, "truecolor");
    const { app, session, terminal } = setup({ theme, saveTheme: (name) => saved.push(name) });
    void app.run();
    const done = idle(session);
    app.submit("hello");
    await done;
    await settle(terminal);

    app.submit("/theme");
    await settle(terminal);
    let screen = terminal.lines().join("\n");
    expect(screen).toContain("Themes · 4");
    expect(screen).toContain("fry-light");
    expect(screen).toContain("contrast");
    expect(screen).toContain("plain");

    // Moving to fry-light redraws everything already on screen in its colours: the user's
    // message keeps its light background, the status line its dark text.
    let mark = terminal.writes.length;
    terminal.input(DOWN);
    await settle(terminal);
    expect(theme.name).toBe("fry-light");
    let drawn = terminal.writes.slice(mark).join("");
    expect(drawn).toContain("48;2;230;237;247");
    expect(drawn).toContain(fg("#1f1b18"));
    expect(terminal.lines().join("\n")).toContain("› hello");

    // esc puts fry back, and nothing is saved.
    mark = terminal.writes.length;
    terminal.input(ESC);
    await settle(terminal);
    expect(theme.name).toBe("fry");
    expect(saved).toEqual([]);
    drawn = terminal.writes.slice(mark).join("");
    const { r, g, b } = colorToRgb(PALETTE.userBg);
    expect(drawn).toContain(`48;2;${r};${g};${b}`);
    expect(drawn).not.toContain("48;2;230;237;247");

    // enter on contrast keeps it and asks the CLI to save it.
    app.submit("/theme");
    await settle(terminal);
    terminal.input(DOWN);
    terminal.input(DOWN);
    await settle(terminal);
    expect(theme.name).toBe("contrast");
    terminal.input(ENTER);
    await settle(terminal);
    expect(theme.name).toBe("contrast");
    expect(saved).toEqual(["contrast"]);
    screen = terminal.lines().join("\n");
    expect(screen).toContain("Using the contrast theme. Saved for next time.");

    // /theme <name> sets one directly; ctrl+c closing the picker also restores.
    app.submit("/theme fry");
    await settle(terminal);
    expect(theme.name).toBe("fry");
    app.submit("/theme");
    await settle(terminal);
    terminal.input(DOWN);
    expect(theme.name).toBe("fry-light");
    terminal.input("\x03");
    await settle(terminal);
    expect(theme.name).toBe("fry");
    expect(saved).toEqual(["contrast", "fry"]);
    app.stop();
  });

  it("loads a user theme and reports a bad colour while keeping the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-themes-"));
    writeFileSync(join(dir, "ocean.json"), JSON.stringify({ extends: "fry", colors: { accent: "#7aa2f7", gold: "not-a-colour", sparkle: "#fff" } }));
    writeFileSync(join(dir, "dusk.json"), JSON.stringify({ extends: "ocean", colors: { text: 252 } }));
    writeFileSync(join(dir, "broken.json"), "{ nope");
    const { themes, warnings } = loadThemes(dir);
    const ocean = themes.find((t) => t.name === "ocean")!;
    expect(colorToRgb(ocean.palette.accent)).toEqual({ r: 122, g: 162, b: 247 });
    expect(ocean.palette.gold).toEqual(PALETTE.gold);
    expect(ocean.palette.text).toEqual(PALETTE.text);
    const dusk = themes.find((t) => t.name === "dusk")!;
    expect(colorToRgb(dusk.palette.accent)).toEqual({ r: 122, g: 162, b: 247 });
    expect(dusk.palette.text).toEqual({ kind: "indexed", index: 252 });
    expect(themes.some((t) => t.name === "broken")).toBe(false);
    expect(warnings).toHaveLength(3);
    expect(warnings.join("\n")).toMatch(/gold = "not-a-colour" is not a colour/);
    expect(warnings.join("\n")).toMatch(/"sparkle" is not a colour name/);
    expect(warnings.join("\n")).toMatch(/broken\.json could not be read/);

    // Started with it: the warnings are on screen and the accent is drawn in the theme's blue.
    const { app, terminal } = setup({ theme: "ocean", themesDir: dir });
    void app.run();
    await settle(terminal);
    const screen = terminal.lines().join("\n");
    expect(screen).toContain('is not a colour (use "#rrggbb"');
    expect(terminal.output()).toContain(foregroundAnsi(parseColor("#7aa2f7"), getTerminalColorMode()));
    app.submit("/theme");
    await settle(terminal);
    expect(terminal.lines().join("\n")).toContain("yours · extends fry");
    app.stop();
  });

  it("uses plain, with no colour at all, when NO_COLOR is set and no theme is chosen", async () => {
    const themes = loadThemes().themes;
    expect(pickTheme(themes, undefined, { NO_COLOR: "1" }).theme.name).toBe("plain");
    expect(pickTheme(themes, undefined, { NO_COLOR: "" }).theme.name).toBe("fry");
    expect(pickTheme(themes, "contrast", { NO_COLOR: "1" }).theme.name).toBe("contrast");
    expect(pickTheme(themes, "nope", {}).warning).toContain('no theme called "nope"');

    const before = process.env.NO_COLOR;
    process.env.NO_COLOR = "1";
    try {
      const { app, session, terminal } = setup({ theme: undefined });
      void app.run();
      const done = idle(session);
      app.submit("hello");
      await done;
      await settle(terminal);
      const out = terminal.output();
      expect(terminal.lines().join("\n")).toContain("Fry demo (offline)");
      expect(out).not.toMatch(/\x1b\[(?:[\d;]*;)?(?:38|48);/);
      app.stop();
    } finally {
      if (before === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = before;
    }
  });
});

describe("key bindings", () => {
  it("reports unknown actions, bad keys and conflicts, keeping the defaults for bad entries", () => {
    const { keys, warnings } = resolveKeybindings({
      bindings: { "app.nope": "ctrl+x", "app.interrupt": "ctrl+banana", "app.modelPicker": "Shift+Tab", "app.todos": ["ctrl+t", "alt+t"], "app.exit": null },
    });
    expect(keys["app.interrupt"]).toEqual(["escape"]);
    expect(keys["app.modelPicker"]).toEqual(["shift+tab"]);
    expect(keys["app.todos"]).toEqual(["ctrl+t", "alt+t"]);
    expect(keys["app.exit"]).toEqual([]);
    const text = warnings.join("\n");
    expect(text).toContain('unknown action "app.nope"');
    expect(text).toContain('app.interrupt = "ctrl+banana" is not a key');
    expect(text).toContain("shift+tab is bound to both app.cycleMode and app.modelPicker");
    expect(warnings).toHaveLength(3);
    // Binding an editor key says so.
    expect(resolveKeybindings({ bindings: { "app.todos": "ctrl+a" } }).warnings.join("\n")).toContain('also the editor\'s key for "Move to line start"');
  });

  it("interrupts on a rebound key, and the old key no longer does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-keys-"));
    const path = join(dir, "keybindings.json");
    writeFileSync(path, JSON.stringify({ bindings: { "app.interrupt": "ctrl+g" } }));
    const { app, session, terminal } = setup({ keybindings: path }, { tokensPerSecond: 300 });
    void app.run();
    let pressed = false;
    session.subscribe((e) => {
      if (e.type === "assistant.delta" && e.kind === "text" && !pressed) {
        pressed = true;
        terminal.input(ESC);
        expect(session.busy).toBe(true);
        terminal.input("\x07");
      }
    });
    const done = idle(session);
    app.submit("start something long");
    await done;
    await settle(terminal);
    const last = session.events().filter((e) => e.type !== "turn.ended").at(-1);
    expect(last?.type === "assistant.message" && last.stopReason).toBe("aborted");
    expect(terminal.lines().join("\n")).toContain("Interrupted");

    app.submit("/keys");
    await settle(terminal);
    const screen = terminal.lines().join("\n");
    expect(screen).toMatch(/app\.interrupt\s+ctrl\+g\s+interrupt the reply/);
    expect(screen).toMatch(/app\.cycleMode\s+shift\+tab/);
    expect(screen).toMatch(/app\.quit\s+ctrl\+c/);
    expect(screen).toMatch(/app\.modelPicker\s+unbound/);
    expect(screen).toMatch(/app\.scrollPageUp\s+pageUp\s+scroll up a page \(full screen only\)/);
    app.submit("/help");
    await settle(terminal);
    expect(terminal.lines().join("\n")).toMatch(/ctrl\+g\s+interrupt the reply/);
    // The banner's key line follows the bindings.
    expect(terminal.lines().join("\n")).toContain("shift+tab mode · ctrl+g interrupt · ctrl+c ×2 quit");
    app.stop();
  });

  it("hands rebound scrolling and search keys to pi-tui's full screen", () => {
    const { app } = setup({ keybindings: { bindings: { "app.scrollTop": "ctrl+t", "app.search": "ctrl+r" } } }, {});
    expect(getKeybindings().getKeys("tui.altScreen.top")).toEqual(["ctrl+t"]);
    expect(getKeybindings().getKeys("tui.altScreen.search")).toEqual(["ctrl+r"]);
    expect(getKeybindings().getKeys("tui.altScreen.pageUp")).toEqual(["pageup"]);
    void app;
    // A later app with the defaults puts pi-tui's own keys back.
    setup();
    expect(getKeybindings().getKeys("tui.altScreen.top")).toEqual(["ctrl+home"]);
  });

  it("shows conflicts on start and runs actions bound to new keys", async () => {
    const { app, terminal } = setup({ keybindings: { bindings: { "app.cycleMode": "ctrl+t", "app.todos": "ctrl+t", "app.toggleThinking": "alt+t" } } });
    void app.run();
    await settle(terminal);
    expect(terminal.lines().join("\n")).toContain("ctrl+t is bound to both app.cycleMode and app.todos; app.cycleMode gets it.");
    terminal.input("\x1bt");
    await settle(terminal);
    expect(terminal.lines().join("\n")).toContain("Showing thinking.");
    app.stop();
  });
});

describe("status line", () => {
  let apps: ChatApp[] = [];
  afterEach(() => {
    for (const a of apps) a.stop();
    apps = [];
  });

  function script(dir: string, name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  }

  /** Reads the JSON on stdin and prints fields from it, with colour, a screen clear and an OSC title. */
  const ECHO_FIELDS = `exec node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const j = JSON.parse(s);
  process.stdout.write("\\x1b[32mSL " + j.model.id + " " + j.mode + " v" + j.version + " ctx=" + j.context.used_percent + " cost=" + j.cost.total_cost_usd + " sid=" + (j.session_id === process.env.EXPECT_SID ? "ok" : "?") + "\\x1b[0m\\x1b[2J\\x1b]0;evil\\x07\\x1b[5A end\\nsecond line\\n");
});'`;

  it("keeps colour codes and strips cursor, clear and OSC sequences", () => {
    expect(sanitizeStatusLine("\x1b[1;32mok\x1b[0m\x1b[2J\x1b[3A\x1b]0;title\x07\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\\r\nnext")).toBe("\x1b[1;32mok\x1b[0mlink\x1b[0m");
    expect(sanitizeStatusLine("plain\tline\x07\n")).toBe("plain line");
    expect(sanitizeStatusLine("\x1b[38;2;1;2;3mrgb")).toBe("\x1b[38;2;1;2;3mrgb\x1b[0m");
  });

  it("draws the script's first line below the built-in line, and runs again on a mode change", async () => {
    const { dir } = setup();
    const cmd = script(dir, "sl.sh", ECHO_FIELDS);
    const { app, session, terminal } = setup({ statusLine: { command: cmd, position: "below" } });
    apps.push(app);
    process.env.EXPECT_SID = session.id;
    void app.run();
    let screen = await waitFor(terminal, "SL demo/fry-demo ask vtest");
    expect(screen).toMatch(/SL demo\/fry-demo ask vtest ctx=0 cost=0 sid=ok end/);
    expect(screen).not.toContain("second line");
    // The built-in status line is still there, above it.
    const rows = terminal.visible().filter((r) => r.trim());
    expect(rows.at(-1)).toContain("SL demo/fry-demo");
    expect(rows.at(-2)).toMatch(/ctx .* 0% of 200k/);
    const out = terminal.output();
    expect(out).toContain("\x1b[32mSL demo/fry-demo");
    expect(out).not.toContain("evil");

    await settle(terminal, 350);
    terminal.input(SHIFT_TAB);
    screen = await waitFor(terminal, "SL demo/fry-demo auto-edit vtest");
    expect(screen).toContain("SL demo/fry-demo auto-edit");
  });

  it('draws it instead of the built-in line with "replace"', async () => {
    const { dir } = setup();
    const cmd = script(dir, "sl.sh", 'cat > /dev/null; printf "MY STATUS\\n"');
    const { app, terminal } = setup({ statusLine: { command: cmd, position: "replace" } });
    apps.push(app);
    void app.run();
    await waitFor(terminal, "MY STATUS");
    await settle(terminal);
    const visible = terminal.visible().join("\n");
    expect(visible).toContain("MY STATUS");
    expect(visible).not.toMatch(/ctx .* of 200k/);
    expect(visible).not.toContain("» ask");
  });

  it("kills a script that takes longer than a second and says so once", async () => {
    const { dir } = setup();
    const { app, terminal } = setup({ statusLine: { command: `cat > /dev/null; sleep 5; echo late` } });
    apps.push(app);
    const started = Date.now();
    void app.run();
    const screen = await waitFor(terminal, "status line command failed", 2500);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(screen).toContain("no answer within 1 s");
    expect(screen).not.toContain("late");
    void dir;
  });

  it("keeps the last good output when the script starts failing, with one warning", async () => {
    const { dir } = setup();
    const counter = join(dir, "runs");
    const cmd = script(dir, "flaky.sh", `cat > /dev/null; echo run >> "${counter}"; if [ -f "${dir}/flag" ]; then echo "oops" >&2; exit 3; fi; touch "${dir}/flag"; echo GOOD LINE`);
    const { app, terminal } = setup({ statusLine: { command: cmd } });
    apps.push(app);
    void app.run();
    await waitFor(terminal, "GOOD LINE");
    for (let i = 0; i < 3; i++) {
      await settle(terminal, 350);
      terminal.input(SHIFT_TAB);
    }
    await waitFor(terminal, "status line command failed");
    await settle(terminal, 400);
    const screen = terminal.lines().join("\n");
    expect(readFileSync(counter, "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(3);
    expect(count(screen, "status line command failed")).toBe(1);
    expect(screen).toContain("exit code 3: oops");
    expect(terminal.visible().join("\n")).toContain("GOOD LINE");
  });

  it("runs at most once per 300 ms however often it is asked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-sl-"));
    mkdirSync(dir, { recursive: true });
    const counter = join(dir, "runs");
    const outputs: string[] = [];
    const runner = new StatusLineRunner(
      { command: `cat > /dev/null; echo run >> "${counter}"; echo ok` },
      {
        cwd: dir,
        input: () => ({ session_id: "s", model: { id: "m", display_name: "M" }, workspace: { current_dir: dir, project_dir: dir }, cost: { total_cost_usd: 0 }, context: { used_percent: 0 }, mode: "ask", version: "t" }),
        onOutput: (l) => outputs.push(l),
        onWarning: () => {},
      },
    );
    for (let i = 0; i < 10; i++) runner.request();
    await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < 10; i++) runner.request();
    await new Promise((r) => setTimeout(r, 600));
    runner.stop();
    expect(runner.runs).toBe(2);
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(2);
    expect(outputs).toEqual(["ok"]);
  });
});
