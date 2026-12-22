import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, type PermissionRequest, Session } from "@fry/core";
import { addressed, interpretSpeech, type Speaker } from "@fry/live";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { type FakeApp, FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { Assistant, type AssistantConfig, type AssistantState } from "../src/assistant/assistant.js";
import { ears, heyCommand, runningHey } from "../src/assistant/command.js";
import { mayGoAhead, question } from "../src/assistant/policy.js";
import { quickCommand, sayLength } from "../src/assistant/quick.js";
import { type SystemControl, systemControl, webAddress } from "../src/assistant/system.js";
import { staysLocal } from "../src/assistant/whisper.js";

// Phase 10: Hey Fry, with an in-memory driver, scripted speech and a scripted model.

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const d = mkdtempSync(join(tmpdir(), "fry-hey-"));
  dirs.push(d);
  return d;
};
const wait = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out: ${what}`);
};

describe("its name", () => {
  const names = ["fry"];
  it("wakes on the name at the start, in the spellings speech to text gives it", () => {
    for (const t of ["Hey Fry", "Hey, Fry!", "Hey Frye. Open the mail", "Okay Fry, turn it down", "Hey fri", "Fry, what time is it?"]) expect(addressed(t, names), t).toBe(true);
    for (const t of ["", "Would you like some fries with that?", "Hey Friday", "Fried rice", "I told Fry about it"]) expect(addressed(t, names), t).toBe(false);
    // "Frye" alone is a word, not the name.
    expect(addressed("Frye is late", names)).toBe(false);
  });

  it("answers to other names; a weekday needs a greeting", () => {
    const wakeWords = ["friday", "jarvis"];
    expect(interpretSpeech("Hey Friday, good morning.", { mode: "wake", wakeWords })).toEqual({ kind: "message", text: "good morning." });
    expect(interpretSpeech("Friday I have a meeting", { mode: "wake", wakeWords })).toMatchObject({ kind: "ignore" });
    expect(interpretSpeech("Jarvis, lock the screen", { mode: "wake", wakeWords })).toEqual({ kind: "message", text: "lock the screen" });
    expect(interpretSpeech("Hey Fry, hello", { mode: "wake", wakeWords })).toMatchObject({ kind: "ignore" });
  });
});

describe("quick commands", () => {
  it.each([
    ["What time is it?", { do: "time" }],
    ["can you tell me the time please", { do: "time" }],
    ["What's today's date?", { do: "date" }],
    ["Turn the volume up", { do: "volume", by: 10 }],
    ["volume down by 20%", { do: "volume", by: -20 }],
    ["Set the volume to fifty percent.", { do: "volume", to: 50 }],
    ["mute", { do: "volume", mute: true }],
    ["Pause the music", { do: "media", key: "pause" }],
    ["next song", { do: "media", key: "next" }],
    ["Set a timer for 5 minutes", { do: "timer", ms: 300_000 }],
    ["set a ten minute timer for the pasta", { do: "timer", ms: 600_000, about: "the pasta" }],
    ["Remind me in half an hour to call Meera", { do: "timer", ms: 1_800_000, about: "call meera" }],
    ["remind me to stretch in two hours", { do: "timer", ms: 7_200_000, about: "stretch" }],
    ["Set a timer for one hour and a half", { do: "timer", ms: 5_400_000 }],
    ["cancel the timer", { do: "cancel-timers" }],
    ["Open Firefox", { do: "open", what: "firefox" }],
    ["please open the calculator app", { do: "open", what: "calculator" }],
    ["search for train times to Pune", { do: "search", query: "train times to pune" }],
    ["lock my computer", { do: "lock" }],
    ["Good morning", { do: "briefing" }],
    ["never mind", { do: "sleep" }],
  ])("%s", (said, means) => expect(quickCommand(said)).toEqual(means));

  it("leaves everything else to the model", () => {
    for (const t of ["write that the volume went down", "open firefox and find me a flight", "open the file I saved yesterday", "what time is it in Tokyo", "play something calm", "delete my timer notes file", "lock the door", "open a new tab"]) expect(quickCommand(t), t).toBeUndefined();
  });

  it("says lengths", () => {
    expect([1000, 90_000, 3_600_000, 5_400_000].map(sayLength)).toEqual(["1 second", "1 minute and 30 seconds", "1 hour", "1 hour and 30 minutes"]);
  });
});

describe("what it may do without asking", () => {
  const home = mkdtempSync(join(tmpdir(), "fry-hey-home-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, ".local/share/fry/assistant/work");
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(home, "notes.txt"), "mine\n");
  const go = (tool: string, args: Record<string, unknown> = {}, gate?: string) => mayGoAhead({ callId: "c", tool, title: "t", suggestedRule: "r", ...(gate ? { gate } : {}) } as PermissionRequest, args, { cwd, home });

  it("goes ahead with apps, the computer, new files and ordinary pages", () => {
    expect(go("live_act", { app: "Files", actions: [{ do: "click", ref: "e1" }, { do: "key", keys: "ctrl+f" }] })).toBe(true);
    expect(go("live_act", { app: "Terminal", actions: [{ do: "read", ref: "e1" }] })).toBe(true);
    expect(go("pc")).toBe(true);
    expect(go("write", { path: "~/Desktop/list.txt" })).toBe(true);
    expect(go("write", { path: "draft.md" })).toBe(true);
    expect(go("web_fetch", { url: "https://wttr.in/Pune?format=3" })).toBe(true);
  });

  it("asks before gates, changes, commands, places programs start from, and anything unknown", () => {
    expect(go("live_act", {}, "it sends or publishes something")).toBe(false);
    expect(go("pc", { action: "shutdown" }, "it ends what is running on this computer")).toBe(false);
    expect(go("write", { path: join(home, "notes.txt") })).toBe(false);
    expect(go("write", { path: "/etc/hosts.new" })).toBe(false);
    for (const p of ["~/.bashrc2", "~/.config/autostart/x.desktop", "~/Library/LaunchAgents/x.plist", "~/AppData/Roaming/x.txt", "~/Desktop/run.sh", "~/Desktop/x.lnk"]) expect(go("write", { path: p }), p).toBe(false);
    expect(go("edit", { path: "~/Desktop/list.txt" })).toBe(false);
    expect(go("bash", { command: "rm -r x" })).toBe(false);
    expect(go("agent")).toBe(false);
    // Typing in a terminal is running a command by another way.
    for (const app of ["gnome-terminal-server", "Windows PowerShell", "Terminal", "Ptyxis", "Windows Command Processor"]) expect(go("live_act", { app, actions: [{ do: "type", text: "ls\n" }] }), app).toBe(false);
    for (const keys of ["win+r", "alt+F2", "super + R"]) expect(go("live_act", { app: "Files", actions: [{ do: "key", keys }] }), keys).toBe(false);
    expect(go("live_act")).toBe(false);
    expect(go("mcp_call")).toBe(false);
    expect(go("web_fetch", { url: `https://a.example/?q=${"x".repeat(200)}` })).toBe(false);
    expect(go("web_fetch", { url: "http://192.168.1.1/admin" })).toBe(false);
    expect(go("web_fetch")).toBe(false);
  });
});

describe("the question it asks", () => {
  it("names the step that matters even when the list is long", () => {
    const steps = Array.from({ length: 20 }, (_, i) => `press "Item ${i}"`).join(", ");
    const words = question({ callId: "c", tool: "live_act", title: `Files: ${steps}, press "Delete"`, gate: 'Files: button "Delete" — it deletes something', suggestedRule: "r" } as PermissionRequest);
    expect(words).toContain('and more. This needs your yes, because it deletes something: Files: button "Delete". Yes or no?');
  });
});

describe("the computer", () => {
  it("opens only web addresses", () => {
    expect(webAddress("github.com")).toBe("https://github.com/");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "ssh://x", "https://me:pw@x.y"]) expect(() => webAddress(bad), bad).toThrow();
  });

  it("changes the volume with the system's own program, never past 100%", async () => {
    const seen: string[][] = [];
    const exec = async (file: string, args: string[]) => {
      seen.push([file, ...args]);
      return "Volume: 0.45\n";
    };
    expect(await systemControl("linux", exec).volume({ by: -10 })).toBe(45);
    expect(seen).toContainEqual(["wpctl", "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "10%-"]);
    seen.length = 0;
    await systemControl("darwin", async (file, args) => (seen.push([file, ...args]), "50\n")).volume({ by: 70 });
    expect(seen).toContainEqual(["osascript", "-e", "set volume output volume 100 without output muted"]);
  });

  it("listens for its name only with speech to text on this computer", () => {
    expect(staysLocal(undefined)).toBe(false);
    expect(staysLocal({ provider: "groq" })).toBe(false);
    expect(staysLocal({ baseUrl: "https://stt.example/v1" })).toBe(false);
    expect(staysLocal({ baseUrl: "http://127.0.0.1:8080/v1" })).toBe(true);
    expect(staysLocal({ command: ["whisper-cli"] })).toBe(true);
    const cloud = { name: "groq", transcribe: async () => "" };
    expect(ears({ voice: { stt: { provider: "groq" } } }, folder(), () => cloud)).toEqual({ transcriber: cloud, standby: false });
  });
});

/** An assistant whose microphone, voice and model are played by the test. */
function setup(opts: { config?: AssistantConfig; apps?: FakeApp[]; standby?: boolean } = {}) {
  const dir = folder();
  const helper = new FakeHelper(opts.apps ?? [mailApp()]);
  helper.overlay = true;
  const said: string[] = [];
  const did: string[] = [];
  const states: AssistantState[] = [];
  const notes: string[] = [];
  let words = "";
  const speaker: Speaker = { say: async (t) => void said.push(t), cancel: () => {} };
  const system: SystemControl = {
    volume: async (c) => (did.push(`volume ${JSON.stringify(c)}`), 40),
    media: async (k) => void did.push(`media ${k}`),
    battery: async () => ({ percent: 20, charging: false }),
    power: async (a) => void did.push(`power ${a}`),
    openUrl: async (u) => void did.push(`open ${u}`),
  };
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const heard: string[] = [];
  const assistant = new Assistant({
    config: { followUpSeconds: 0.2, ...opts.config },
    dataDir: dir,
    timersFile: join(dir, "timers.json"),
    cwd: dir,
    helper,
    transcriber: { name: "test", transcribe: async () => (heard.push(words), words) },
    speaker,
    system,
    standby: opts.standby ?? true,
    openSession: async () => {
      const session = Session.create({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, mode: "ask" });
      return { session, dispose: async () => session.close() };
    },
    notify: (_t, b) => void notes.push(b),
    log: () => {},
    onState: (s) => void states.push(s),
    now: () => new Date(2026, 11, 22, 9, 5),
  });
  closers.push(async () => {
    await assistant.close();
    log.close();
  });
  const speech = (text: string, partial?: string) => {
    helper.emit({ event: "speech-start" });
    if (partial !== undefined) {
      words = partial;
      helper.emit({ event: "speech-partial", ms: 1300, wav: "" });
    }
    return new Promise<void>((r) => setTimeout(r, partial === undefined ? 0 : 15)).then(() => {
      words = text;
      helper.emit({ event: "speech-end", ms: 1500, wav: "" });
    });
  };
  return { dir, helper, said, did, states, notes, provider, log, assistant, speech, heard };
}

describe("the assistant", () => {
  it("sleeps through talk that is not for it, and keeps nothing of it", async () => {
    const t = setup();
    await t.assistant.start();
    await t.speech("we should open the window", "we should open");
    await wait(() => t.heard.length === 2, "both transcriptions");
    await new Promise((r) => setTimeout(r, 30));
    expect(t.states).toEqual([]);
    expect(t.said).toEqual([]);
    expect(t.log.listSessions?.({}) ?? []).toHaveLength(0);
  });

  it("shows the orb before the sentence is over, answers, listens for more, and sleeps", async () => {
    const t = setup();
    await t.assistant.start();
    t.helper.emit({ event: "speech-start" });
    const first = t.speech("Hey Fry, what time is it?", "Hey Fry, what");
    await wait(() => t.states.includes("listening"), "the orb");
    expect(t.said).toEqual([]);
    await first;
    await wait(() => t.said.length === 1, "the answer");
    expect(t.said).toEqual(["It's 9:05 AM."]);
    await wait(() => t.states.filter((s) => s === "listening").length === 2, "listening for more");
    // Without the name, right after a reply.
    await t.speech("turn the volume down");
    await wait(() => t.did.length === 1, "the volume");
    await wait(() => t.assistant.state === "asleep", "sleep");
    await t.speech("turn the volume down");
    await new Promise((r) => setTimeout(r, 40));
    expect(t.did).toEqual(['volume {"do":"volume","by":-10}']);
    expect(t.helper.shellCalls.filter((c) => c.method === "Orb").map((c) => JSON.parse(c.args[0] as string).state)).toEqual(["listening", "speaking", "listening", "speaking", "listening", "asleep"]);
  });

  it("does ordinary work in apps at once, and asks aloud before a gate", async () => {
    const t = setup();
    await t.assistant.start();
    t.provider.queue(
      { calls: [{ name: "live_look", args: { app: "geary" } }] },
      { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "click", ref: "e1" }] } }] },
      { text: "It's sent." },
    );
    // The first pressable control of the fake mail app that is gated.
    const app = t.helper.apps_[0]!;
    app.controls = [{ role: "button", name: "Send", onPress: (a) => (a.state = { sent: true }) }];
    await t.speech("Hey Fry, send my draft to Ada");
    await wait(() => t.assistant.state === "asking" && t.said.length === 1, "the question");
    expect(t.said[0]).toMatch(/"Send".*needs your yes, because it sends or publishes something\. Yes or no\?$/);
    expect(app.state?.sent).toBeFalsy();
    await new Promise((r) => setTimeout(r, 20));
    await t.speech("Yes.");
    await wait(() => t.said.includes("It's sent."), "the reply");
    expect(app.state?.sent).toBe(true);
    const asked = t.helper.shellCalls.filter((c) => c.method === "Ask" || c.method === "Answered").map((c) => c.method);
    expect(asked).toEqual(["Ask", "Answered"]);
  });

  it("does nothing on a no, and tells the model", async () => {
    const t = setup();
    await t.assistant.start();
    t.provider.queue({ calls: [{ name: "bash", args: { command: "touch made" } }] }, { text: "Okay, I left it." });
    await t.speech("Fry, make a file");
    await wait(() => t.assistant.state === "asking" && t.said.length === 1, "the question");
    await new Promise((r) => setTimeout(r, 20));
    await t.speech("no");
    await wait(() => t.said.includes("Okay, I left it."), "the reply");
    expect(existsSync(join(t.dir, "made"))).toBe(false);
  });

  it("stops at once when told to", async () => {
    const t = setup();
    await t.assistant.start();
    t.provider.queue({ calls: [{ name: "bash", args: { command: "sleep 20" } }] }, { text: "never said" });
    await t.speech("Fry, do something long");
    await wait(() => t.assistant.state === "asking", "the question");
    t.helper.emit({ event: "shell-command", command: "stop" });
    await wait(() => t.assistant.state === "asleep", "sleep");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.said).not.toContain("never said");
  });

  it("is deaf while the screen is locked", async () => {
    const t = setup();
    await t.assistant.start();
    t.helper.locked_ = true;
    await t.speech("Hey Fry, open the mail", "Hey Fry");
    t.assistant.talk();
    t.assistant.type("mute");
    await new Promise((r) => setTimeout(r, 60));
    expect(t.did).toEqual([]);
    expect(t.states).not.toContain("listening");
  });

  it("with a cloud service listens only after the hotkey", async () => {
    const t = setup({ standby: false });
    await t.assistant.start();
    expect(t.helper.listening).not.toHaveProperty("partialMs");
    await t.speech("Hey Fry, mute");
    await new Promise((r) => setTimeout(r, 30));
    expect(t.heard).toEqual([]);
    t.helper.emit({ event: "shell-command", command: "talk" });
    await wait(() => t.assistant.state === "listening", "listening");
    await t.speech("mute");
    await wait(() => t.did.length === 1, "mute");
  });

  it("speaks a timer when it is due, also after a restart", async () => {
    const t = setup();
    writeFileSync(join(t.dir, "timers.json"), JSON.stringify([{ due: Date.now() + 80, about: "check the oven" }]));
    await t.assistant.start();
    await wait(() => t.said.length === 1, "the reminder");
    expect(t.said).toEqual(["Reminder: check the oven."]);
  });

  it("without an animation on the desktop, a notification says it listens", async () => {
    const t = setup();
    t.helper.overlay = false;
    await t.assistant.start();
    await t.speech("Hey Fry");
    await wait(() => t.notes.length === 1, "the notification");
  });
});

describe("fry hey", () => {
  it("runs, takes requests from another terminal, and stops", async () => {
    const dataDir = folder();
    const lines: string[] = [];
    const did: string[] = [];
    const ctx = {
      dataDir,
      config: { followUpSeconds: 0 },
      print: (l: string) => void lines.push(l),
      notify: () => {},
      transcriber: () => ({ name: "test", transcribe: async () => "" }),
      openSession: () => Promise.reject(new Error("not needed")),
      helper: new FakeHelper([]),
      speaker: { say: async () => {}, cancel: () => {} },
      system: { media: async (k: string) => void did.push(k) } as unknown as SystemControl,
    };
    const running = heyCommand([], ctx);
    await wait(() => runningHey(dataDir) !== undefined, "start");
    const info = runningHey(dataDir)!;
    expect((await fetch(`http://127.0.0.1:${info.port}/say`, { method: "POST", body: "pause the music" })).status).toBe(403);
    expect(did).toEqual([]);
    expect(await heyCommand(["pause", "the", "music"], ctx)).toBe(0);
    await wait(() => did.length === 1, "the music");
    expect(await heyCommand(["status"], ctx)).toBe(0);
    expect(lines.at(-1)).toMatch(/^Running/);
    await heyCommand(["stop"], ctx);
    expect(await running).toBe(0);
    expect(runningHey(dataDir)).toBeUndefined();
  });
});
