import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { heyCommand } from "../src/assistant/command.js";
import { closest } from "../src/assistant/sounds.js";
import { closeReason, setupMessage } from "../src/assistant/gemini-live.js";
import { Learned } from "../src/assistant/learn.js";
import { findTask, TASKS } from "../src/assistant/tasks.js";
import { asksSomething, isCommand, takeLater, worthSaying } from "../src/assistant/words.js";
import { FakeGemini } from "./fixtures-gemini.js";
import { folder, setup, wait } from "./hey-harness.js";

// Hey Fry 2: quiet, spoken over, sent away, learning, and talking with Gemini Live.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A driver that can be spoken over: it plays sound, and sends what the microphone hears. */
class OpenHelper extends FakeHelper {
  streaming = false;
  played = 0;
  hushed = 0;
  /** ms until what is played is over; a second of sound is not waited for. */
  playMs = 20;
  async stream(on: boolean) {
    this.streaming = on;
    return { ok: true };
  }
  async play() {
    const mine = ++this.played;
    setTimeout(() => mine === this.played && this.emit({ event: "played" }), this.playMs);
    return { ok: true };
  }
  async hush() {
    this.hushed++;
    this.played++;
    return { ok: true };
  }
  /** 40 ms of the microphone. */
  mic(level: number) {
    const pcm = Buffer.alloc(1280);
    for (let i = 0; i < 640; i++) pcm.writeInt16LE(Math.round((Math.random() * 2 - 1) * level), i * 2);
    this.emit({ event: "sound", pcm: pcm.toString("base64") });
  }
}

const open = () => new OpenHelper([mailApp()]);
const render = async () => ({ pcm: Buffer.alloc(9600), rate: 24_000 });

describe("when it speaks", () => {
  it("tells orders from questions", () => {
    for (const t of ["Open Spotify", "can you turn it down?", "Please send this to Ada", "I want you to close the window", "play some jazz"]) expect(isCommand(t), t).toBe(true);
    for (const t of ["What's on my calendar?", "read me the last mail", "is it going to rain", "find my flight and tell me when it leaves"]) expect([isCommand(t), asksSomething(t)], t).toEqual([false, true]);
    expect([worthSaying("Done."), worthSaying("I couldn't find it."), worthSaying("Which one?")]).toEqual([false, true, true]);
    expect(takeLater("Done.\nLater: Shall I also mute it?")).toEqual({ reply: "Done.", later: "Shall I also mute it?" });
  });

  it("says nothing after a command, but says what went wrong", async () => {
    const t = setup();
    await t.assistant.start();
    t.provider.queue({ text: "Done." }, { text: "I couldn't find that folder." });
    await t.speech("Hey Fry, tidy up my desktop");
    await wait(() => t.shown().some((o) => o.state === "listening" && o.text === "Done."), "done, on the screen");
    expect(t.said).toEqual([]);
    await t.speech("Fry, sort the holiday folder");
    await wait(() => t.said.length === 1, "the problem");
    expect(t.said).toEqual(["I couldn't find that folder."]);
  });

  it("speaks after everything when asked to", async () => {
    const t = setup({ config: { replies: "always" } });
    await t.assistant.start();
    await t.speech("Hey Fry, turn the volume up");
    await wait(() => t.said.length === 1, "the reply");
    expect(t.said).toEqual(["Volume 40 percent."]);
  });

  it("asks what can wait only in a pause, and once", async () => {
    const t = setup({ config: { followUpSeconds: 0.4 } });
    await t.assistant.start();
    t.provider.queue({ text: "Done.\nLater: Shall I close the old ones?" }, { text: "Done.\nLater: And mute it?" });
    await t.speech("Hey Fry, tidy up my windows");
    await wait(() => t.said.length === 1, "the question");
    expect(t.said).toEqual(["Shall I close the old ones?"]);
    await t.speech("Fry, sort my notes");
    await wait(() => t.provider.requests.length === 2 && t.assistant.state === "listening", "the second task");
    // The user goes on: the question is dropped.
    await t.speech("volume 40");
    await pause(500);
    expect(t.said).toHaveLength(1);
  });

  it("waits for the rest of a sentence, and then asks for it", async () => {
    const t = setup();
    await t.assistant.start();
    await t.speech("Hey Fry, set the volume to");
    await pause(50);
    await t.speech("fifty percent");
    await wait(() => t.did.length === 1, "the volume");
    expect(t.did).toEqual(['volume {"do":"volume","to":50}']);
    expect(t.provider.requests).toHaveLength(0);
  });
});

describe("sending it away", () => {
  it("goes on Escape and on bye, in the middle of its work, without a word", async () => {
    for (const how of ["escape", "Bye Fry.", "okay bye"]) {
      const t = setup();
      await t.assistant.start();
      t.provider.queue({ calls: [{ name: "bash", args: { command: "sleep 20" } }] }, { text: "never said" });
      await t.speech("Fry, do something long");
      await wait(() => t.provider.requests.length === 1, "the work");
      await pause(60);
      if (how === "escape") t.helper.emit({ event: "shell-command", command: "dismiss" });
      else await t.speech(how);
      await wait(() => t.assistant.state === "asleep", `sleep after ${how}`);
      await pause(60);
      expect(t.said, how).toEqual([]);
      expect(t.assistant.state).toBe("asleep");
    }
  });

  it("does not take a bye that is not for it", async () => {
    const t = setup();
    await t.assistant.start();
    await t.speech("Okay, bye!");
    await pause(40);
    expect(t.states).toEqual([]);
  });
});

describe("being spoken over", () => {
  const talking = async () => {
    const helper = open();
    helper.playMs = 60_000;
    const t = setup({ helper, speaker: { render } });
    await t.assistant.start();
    await t.speech("Hey Fry, what time is it?");
    await wait(() => helper.streaming && helper.played > 0, "it speaks");
    // Headphones: the microphone hears only the room.
    for (let i = 0; i < 40; i++) helper.mic(20);
    expect(helper.hushed).toBe(0);
    for (let i = 0; i < 25 && helper.hushed === 0; i++) helper.mic(9000);
    return { t, helper };
  };

  it("is silent at once, listens without its name, and does the new thing", async () => {
    const { t, helper } = await talking();
    expect(helper.hushed).toBe(1);
    await wait(() => t.assistant.state === "listening", "listening");
    const played = helper.played;
    await t.speech("volume 40");
    await wait(() => t.did.length === 1, "the volume");
    await pause(40);
    expect(helper.played).toBe(played);
  });

  it("goes on when it was only its own voice", async () => {
    const { t, helper } = await talking();
    const played = helper.played;
    helper.playMs = 20;
    await t.speech("It's 9.05 AM.");
    await wait(() => helper.played > played, "it says it again");
    expect(t.provider.requests).toHaveLength(0);
  });
});

describe("understanding", () => {
  it("knows how every system does a task", () => {
    for (const task of TASKS) for (const say of task.say) for (const p of ["darwin", "win32", "linux"] as const) if (p === "darwin" ? task.mac : p === "win32" ? task.win : task.linux) expect(findTask(say, p)?.id, `${say} on ${p}`).toBe(task.id);
  });

  it("hears past wrong words, and leaves what only looks alike", () => {
    for (const [said, id] of [["close the tap", "close-tab"], ["scroll town", "scroll-down"], ["take a screen shot", "screenshot"], ["go fool screen", "full-screen"], ["open wi-fi settings", "wifi"], ["on do that", "undo"]] as const) expect(findTask(said, "darwin")?.id, said).toBe(id);
    for (const said of ["close the door", "close all tabs", "delete this tab from the sheet", "save this email as a pdf", "don't close this tab", "turn off wifi", "shut down", "send this"]) expect(findTask(said, "darwin"), said).toBeUndefined();
    const apps = ["Safari", "Spotify", "Slack", "WhatsApp", "Notes", "Notion"];
    expect(["spotty fly", "sofari", "what's app", "my bank", "the news"].map((s) => closest(s, apps))).toEqual(["Spotify", "Safari", "WhatsApp", undefined, undefined]);
  });

  it("presses the keys for a task, and opens the app that was meant", async () => {
    const t = setup({ installed: ["Spotify", "Slack"] });
    await t.assistant.start();
    await wait(() => t.helper.inputStarted >= 0 && t.log.listSessions({}).length === 1, "getting ready");
    await pause(50);
    await t.speech("Hey Fry, clothes this tab");
    await wait(() => t.helper.keys_.length > 0, "the keys");
    expect(t.helper.keys_.at(-1)).toContain(process.platform === "darwin" ? "cmd+w" : "ctrl+w");
    expect(t.said).toEqual([]);
    expect(t.provider.requests).toHaveLength(0);
  });
});

describe("learning", () => {
  const learned = () => new Learned(join(folder(), "learned.json"));

  it("does by itself what the model did twice for the same words", async () => {
    const t = setup();
    await t.assistant.start();
    const jazz = { calls: [{ name: "pc", args: { action: "volume", percent: 15 } }] };
    t.provider.queue(jazz, { text: "Done." }, jazz, { text: "Done." });
    for (const n of [1, 2]) {
      await t.speech("Fry, make it cosy in here");
      await wait(() => t.did.length === n && t.assistant.state !== "working", `time ${n}`);
      await pause(30);
    }
    const asked = t.provider.requests.length;
    await t.speech("Fry, make it cosy in here");
    await wait(() => t.did.length === 3, "the third time");
    expect(t.provider.requests).toHaveLength(asked);
  });

  it("learns from being corrected", () => {
    const l = learned();
    l.heard("open slag");
    expect(l.heard("No, I said open Slack")).toBe("open Slack");
    expect(l.know("open slag").means).toBe("open slack");
    // A change of mind is not a mishearing.
    l.heard("open the calendar");
    expect(l.heard("no, I meant play some music")).toBe("play some music");
    expect(l.know("open the calendar")).toEqual({});
    expect(l.heard("no, that's fine")).toBe("no, that's fine");
  });

  it("keeps what it is told, nothing private, and forgets", () => {
    const l = learned();
    expect(l.note("my sister is called Meera")).toBe(true);
    expect(l.teach("movie time", "open Netflix")).toBe(true);
    for (const secret of ["my password is swordfish", "the pin is 4821", "card number 1234 5678"]) expect(l.note(secret), secret).toBe(false);
    expect(l.about()).toContain("Meera");
    expect(l.know("Movie time!").means).toBe("open Netflix");
    expect(l.list()).toHaveLength(2);
    expect([l.forget(9), l.forget(1), l.list().length, l.forget("all"), l.list().length, l.about()]).toEqual([false, true, 1, true, 0, ""]);
  });

  it("keeps it in one file only the user can read, and nothing when it is off", () => {
    const file = join(folder(), "learned.json");
    new Learned(file).note("I like short answers");
    expect(readFileSync(file, "utf8")).toContain("short answers");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(new Learned(join(folder(), "x.json"), false).note("something else")).toBe(false);
  });
});

describe("Gemini Live", () => {
  const servers: FakeGemini[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.close();
  });

  const talk = async (opts: Parameters<typeof setup>[0] = {}, refuse?: { code: number; reason: string }) => {
    const gemini = await FakeGemini.start(refuse);
    servers.push(gemini);
    const helper = open();
    const t = setup({ helper, gemini: { key: "test-key", host: gemini.host }, ...opts, speaker: { render } });
    await t.assistant.start();
    return { ...t, helper, gemini };
  };
  /** The name is heard while the user still speaks. */
  const call = async (t: Awaited<ReturnType<typeof talk>>) => {
    t.helper.emit({ event: "speech-start" });
    await t.speech("Hey Fry, something", "Hey Fry, some");
    if (t.gemini.keys.length === 0) await wait(() => t.gemini.got.length > 0, "the connection");
    await wait(() => t.helper.streaming, "the microphone");
  };

  it("sends nothing before its name, and nothing after it is gone", async () => {
    const t = await talk();
    await t.speech("we should open the window", "we should open");
    t.helper.mic(3000);
    await pause(40);
    expect([t.gemini.keys, t.helper.streaming]).toEqual([[], false]);
    await call(t);
    t.helper.mic(3000);
    await wait(() => t.gemini.sound >= 1280, "sound");
    expect(t.gemini.got[0]!.setup.model).toBe("models/gemini-4-live");
    t.helper.emit({ event: "shell-command", command: "dismiss" });
    await wait(() => !t.helper.streaming, "the end of it");
    const before = t.gemini.sound;
    t.helper.mic(3000);
    await pause(40);
    expect(t.gemini.sound).toBe(before);
  });

  it("does a simple command at once and says nothing about it", async () => {
    const t = await talk();
    await call(t);
    t.gemini.hears("Hey Fry, make it quieter");
    t.gemini.calls("1", "computer", { action: "volume", change: -10 });
    t.gemini.says("Sure, turning it down.");
    t.gemini.turnDone();
    await wait(() => t.gemini.results.length === 1, "the result");
    expect(t.did).toEqual(['volume {"do":"volume","by":-10}']);
    expect(t.gemini.results[0]).toMatchObject({ name: "computer", scheduling: "SILENT" });
    await pause(80);
    expect([t.helper.played, t.said]).toEqual([0, []]);
  });

  it("lets the user hear the answer to a question", async () => {
    const t = await talk();
    await call(t);
    t.gemini.hears("Hey Fry, how high is Mount Everest?");
    t.gemini.says("About 8849 metres.");
    t.gemini.turnDone();
    await wait(() => t.helper.played > 0, "the answer");
    await wait(() => t.assistant.state === "listening", "listening for more");
  });

  it("asks what can wait when the user pauses, though the model ends its turn meanwhile", async () => {
    const t = await talk({ config: { followUpSeconds: 1 } });
    await call(t);
    t.gemini.hears("Hey Fry, make it quieter");
    t.gemini.calls("1", "ask_later", { question: "Shall I mute it at night?" });
    await wait(() => t.gemini.results.length === 1, "the result");
    await pause(30);
    t.gemini.turnDone();
    await wait(() => t.shown().some((o) => o.text?.includes("Shall I mute it at night?")), "the question");
  });

  it("shows the answer when it has no voice", async () => {
    const t = await talk({ config: { speak: false } });
    await call(t);
    t.gemini.hears("Hey Fry, how high is Mount Everest?");
    t.gemini.says("About 8849 metres.");
    t.gemini.turnDone();
    await wait(() => t.notes.includes("About 8849 metres."), "the answer");
    expect(t.helper.played).toBe(0);
  });

  it("takes a bare yes to its own offer to remember, whatever the model makes of it", async () => {
    const t = await talk({ config: { followUpSeconds: 1 } });
    const act = { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "set", ref: "e1", text: "mia" }, { do: "set", ref: "e2", text: "Report" }, { do: "toggle", ref: "e3", on: true }] } }] };
    await call(t);
    for (const time of [1, 2]) {
      t.provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, act, { text: "Done." });
      t.gemini.hears("Prepare the weekly report");
      // The model puts it differently each time.
      t.gemini.calls(String(time), "do_task", { request: `Fill in the report, please (${time})` });
      await wait(() => t.gemini.results.length === time, `time ${time}`);
      t.gemini.turnDone();
      // It learns what is asked for again, not what is said twice in a row.
      if (time === 1) await pause(1100);
    }
    await wait(() => t.shown().some((o) => o.text?.includes("Shall I remember how to do that?")), "the offer");
    t.gemini.hears("Yes.");
    t.gemini.says("Great!");
    t.gemini.turnDone();
    await wait(() => t.routines.list().length === 1, "the routine");
    expect(t.routines.list()[0]).toMatchObject({ name: "prepare-the-weekly-report" });
  }, 15_000);

  it("gives bigger things to Fry's own agent, and takes only the user's yes", async () => {
    const t = await talk();
    const app = t.helper.apps_[0]!;
    app.controls = [{ role: "button", name: "Send", onPress: (a) => (a.state = { sent: true }) }];
    t.provider.queue({ calls: [{ name: "live_look", args: { app: "geary" } }] }, { calls: [{ name: "live_act", args: { app: "geary", actions: [{ do: "click", ref: "e1" }] } }] }, { text: "Done." });
    await call(t);
    t.gemini.hears("Hey Fry, send my draft to Ada");
    t.gemini.calls("1", "do_task", { request: "Send my draft to Ada" });
    await wait(() => t.assistant.state === "asking", "the question");
    // Whatever the model says or does now counts for nothing.
    t.gemini.hears("yes");
    t.gemini.calls("2", "computer", { action: "mute" });
    await wait(() => t.gemini.results.length === 1, "the refusal");
    expect(app.state?.sent).toBeFalsy();
    expect(t.did).toEqual([]);
    const before = t.gemini.sound;
    t.helper.mic(3000);
    await wait(() => t.gemini.got.some((m) => m.realtimeInput?.audioStreamEnd), "the pause");
    expect(t.gemini.sound).toBe(before);
    await pause(150);
    await t.speech("Yes.");
    await wait(() => app.state?.sent === true, "the mail");
    await wait(() => t.gemini.results.length === 2, "the result");
    expect(t.gemini.results[1]).toMatchObject({ name: "do_task", scheduling: "SILENT" });
  });

  it("goes when the user says bye, whatever the model makes of it", async () => {
    const t = await talk();
    await call(t);
    t.gemini.hears("Okay, bye");
    await wait(() => t.assistant.state === "asleep", "sleep");
    t.gemini.says("Goodbye!");
    t.gemini.turnDone();
    await pause(60);
    expect(t.helper.played).toBe(0);
  });

  it("understands on this computer when Google does not answer, and keeps the key to itself", async () => {
    const t = await talk({}, { code: 1008, reason: "API key not valid" });
    await t.speech("Hey Fry, volume 40", "Hey Fry, vol");
    await wait(() => t.did.length === 1, "the volume");
    expect(t.did).toEqual(['volume {"do":"volume","to":40}']);
    expect(t.notes.join(" ")).toContain("fry auth set gemini");
    expect(t.notes.join(" ")).not.toContain("test-key");
    expect(closeReason(1011, "bad url wss://x/?key=abc", "m")).not.toContain("abc");
    // For a while it does not try again.
    await t.speech("Hey Fry, mute", "Hey Fry, mu");
    await wait(() => t.did.length === 2, "mute");
    expect(t.gemini.keys).toHaveLength(1);
  });

  it("asks for what Google's reference says", () => {
    const m = setupMessage({ instructions: "x", tools: [{ name: "a", description: "b" }], resume: "h" }) as { setup: Record<string, any> };
    expect(m.setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(m.setup.sessionResumption).toEqual({ handle: "h" });
    expect(m.setup.tools[0].functionDeclarations[0]).toEqual({ name: "a", description: "b", behavior: "NON_BLOCKING" });
  });
});

describe("fry hey speakers", () => {
  const run = async (self: boolean, user: boolean) => {
    const lines: string[] = [];
    const helper = open();
    helper.playMs = 60;
    let said = 0;
    const speaker = {
      say: async () => {},
      cancel: () => {},
      render: async () => {
        // What the microphone gets while each sentence plays: the first shows how loud Fry comes back, the last is the one the user speaks over.
        const loud = ++said > 2 && (said <= 4 ? self : user);
        for (let i = 0; i < 40; i++) setTimeout(() => helper.mic(loud ? 14_000 : 60), 5 + i);
        return { pcm: Buffer.alloc(9600), rate: 24_000 };
      },
    };
    const code = await heyCommand(["speakers"], { dataDir: folder(), config: {}, print: (l: string) => void lines.push(l), notify: () => {}, transcriber: () => ({ name: "t", transcribe: async () => "" }), openSession: () => Promise.reject(new Error("no")), helper, speaker } as never);
    return { code, text: lines.join("\n"), helper };
  };

  it("says whether it hears itself, and whether it hears the user", async () => {
    const [good, echo, deaf] = await Promise.all([run(false, true), run(true, true), run(false, false)]);
    expect(good.code, good.text).toBe(0);
    expect(good.text).toContain("✓ It did not take its own voice for yours.");
    expect(good.text).toContain("✓ It heard you");
    expect(echo.code).toBe(1);
    expect(echo.text).toContain("because it heard itself");
    expect(deaf.text).toContain("✗ It did not notice you.");
  }, 15_000);
});
