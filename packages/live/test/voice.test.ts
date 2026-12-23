import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { LiveController } from "../src/controller.js";
import { apiTranscriber, cleanTranscript, commandTranscriber, interpretSpeech, speakable, type Transcriber, VoiceControl, type VoiceIntent, type VoiceTarget } from "../src/voice.js";
import { FakeHelper, mailApp } from "./fake-helper.js";

// Phase 8 §14.3: voice. The helper's events are played by hand; speech to text is a stand-in.

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("what an utterance means", () => {
  const wake = { mode: "wake" as const };
  it("keeps only the words of a transcript, without whisper's timestamps or sound labels", () => {
    expect(cleanTranscript("[00:00:00.000 --> 00:00:02.000]   Fry, type hello.\n")).toBe("Fry, type hello.");
    expect(cleanTranscript(" [BLANK_AUDIO]\n")).toBe("");
    expect(cleanTranscript("(crowd chattering) (crowd chattering)")).toBe("");
    expect(cleanTranscript("♪ *sighs* Fry, [MUSIC] carry on")).toBe("Fry, carry on");
  });

  it("acts in wake mode only on what starts with the wake word, and drops the word", () => {
    expect(interpretSpeech("Open the settings.", wake)).toEqual({ kind: "ignore", why: "not addressed" });
    expect(interpretSpeech("Fry, open the settings.", wake)).toEqual({ kind: "message", text: "open the settings." });
    expect(interpretSpeech("Hey Fry open the settings", wake)).toEqual({ kind: "message", text: "open the settings" });
    expect(interpretSpeech("Fried rice tonight", wake)).toEqual({ kind: "ignore", why: "not addressed" });
    expect(interpretSpeech("Fry.", wake)).toEqual({ kind: "wake" });
    expect(interpretSpeech("open the settings", { ...wake, armed: true })).toEqual({ kind: "message", text: "open the settings" });
    expect(interpretSpeech("Computer, stop", { mode: "wake", wakeWord: "computer" })).toEqual({ kind: "command", command: "stop" });
    expect(interpretSpeech("  ", wake)).toEqual({ kind: "ignore", why: "empty" });
  });

  it("drops a name that was recognised at first and misheard in the whole sentence", () => {
    const heard = { ...wake, heardName: true };
    expect(interpretSpeech("Hey, for I, what time is it?", heard)).toEqual({ kind: "message", text: "what time is it?" });
    expect(interpretSpeech("Hey Frau open the settings", heard)).toEqual({ kind: "message", text: "open the settings" });
    expect(interpretSpeech("Fly, open the settings", heard)).toEqual({ kind: "message", text: "open the settings" });
    expect(interpretSpeech("Hey Fry, open the settings, please", heard)).toEqual({ kind: "message", text: "open the settings, please" });
    expect(interpretSpeech("Hey, for I.", heard)).toEqual({ kind: "wake" });
    expect(interpretSpeech("Open the settings and turn the sound off", heard)).toEqual({ kind: "message", text: "Open the settings and turn the sound off" });
    expect(interpretSpeech("Hey, for I, what time is it?", wake)).toEqual({ kind: "ignore", why: "not addressed" });
  });

  it("answers an approval with a bare yes or no, even without the wake word", () => {
    const pending = { ...wake, approvalPending: true };
    expect(interpretSpeech("Yes.", pending)).toEqual({ kind: "approve", decision: "allow" });
    expect(interpretSpeech("Go ahead!", pending)).toEqual({ kind: "approve", decision: "allow" });
    expect(interpretSpeech("Fry, no", pending)).toEqual({ kind: "approve", decision: "deny" });
    // "stop" while asked is an answer, not the end of live control.
    expect(interpretSpeech("Stop", pending)).toEqual({ kind: "approve", decision: "deny" });
    expect(interpretSpeech("Yes", wake)).toEqual({ kind: "ignore", why: "not addressed" });
    expect(interpretSpeech("Fry, send it to Ada instead", pending)).toEqual({ kind: "message", text: "send it to Ada instead" });
  });

  it("takes live commands, and everything in open mode; talk mode needs arming", () => {
    expect(interpretSpeech("Fry, pause", wake)).toEqual({ kind: "command", command: "pause" });
    expect(interpretSpeech("Fry carry on", wake)).toEqual({ kind: "command", command: "resume" });
    expect(interpretSpeech("open the settings", { mode: "open" })).toEqual({ kind: "message", text: "open the settings" });
    expect(interpretSpeech("open the settings", { mode: "talk" })).toEqual({ kind: "ignore", why: "not addressed" });
    expect(interpretSpeech("open the settings", { mode: "talk", armed: true })).toEqual({ kind: "message", text: "open the settings" });
  });

  it("reads replies aloud without code or links", () => {
    expect(speakable("Done. See [the docs](https://x.y/z) and `fry live`:\n```\ncode\n```\nhttps://a.b")).toBe("Done. See the docs and fry live: (code) a link");
    expect(speakable("word ".repeat(200), 20)).toBe("word word word word…");
  });
});

describe("speech to text", () => {
  it("posts the WAV to an OpenAI-compatible server", async () => {
    let seen: { url?: string; auth?: string; body: string } = { body: "" };
    const server = createServer((req, res) => {
      let body = "";
      req.setEncoding("latin1");
      req.on("data", (c: string) => (body += c));
      req.on("end", () => {
        seen = { url: req.url!, auth: req.headers.authorization!, body };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ text: " Fry, use Porto. " }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const stt = apiTranscriber({ baseUrl: `http://127.0.0.1:${port}/v1/`, model: "whisper-1", apiKey: "k-test", language: "en" });
      expect(stt.name).toBe(`http://127.0.0.1:${port}/v1 whisper-1`);
      expect(await stt.transcribe(Buffer.from("RIFF....WAVE"))).toBe("Fry, use Porto.");
      expect(seen.url).toBe("/v1/audio/transcriptions");
      expect(seen.auth).toBe("Bearer k-test");
      expect(seen.body).toContain('name="model"\r\n\r\nwhisper-1');
      expect(seen.body).toContain('name="language"\r\n\r\nen');
      expect(seen.body).toContain('filename="speech.wav"');
      expect(seen.body).toContain("RIFF....WAVE");
      expect(apiTranscriber({ provider: "groq" }).name).toBe("groq whisper-large-v3-turbo");
    } finally {
      server.close();
    }
  });

  it("runs a local program on a temporary WAV, keeps only the words, and removes the file", async () => {
    // Prints the file's name and content as whisper.cpp prints a segment.
    const stt = commandTranscriber([process.execPath, "-e", "const f=process.argv[1];console.log('[00:00:00.000 --> 00:00:01.000]  '+require('fs').readFileSync(f,'utf8')+' '+f)", "{file}"]);
    const out = await stt.transcribe(Buffer.from("hello there"));
    const file = out.split(" ").at(-1)!;
    expect(out).toBe(`hello there ${file}`);
    expect(file).toMatch(/fry-voice-.*speech\.wav$/);
    expect(existsSync(file)).toBe(false);
    await expect(commandTranscriber([process.execPath, "-e", "process.exit(3)"]).transcribe(Buffer.from(""))).rejects.toThrow(/exited with 3/);
  });
});

/** Speech to text that answers from a list, in order. */
function scripted(...texts: string[]): Transcriber & { calls: number } {
  return {
    name: "scripted",
    calls: 0,
    async transcribe() {
      this.calls++;
      return texts.shift() ?? "";
    },
  };
}

function fakeTarget() {
  const log: string[] = [];
  let holds = 0;
  const state = { busy: false, pending: undefined as string | undefined, held: 0 };
  const target: VoiceTarget = {
    busy: () => state.busy,
    pendingApproval: () => state.pending,
    hold: () => {
      holds++;
      state.held++;
      log.push("hold");
      return () => {
        state.held--;
        log.push("release");
      };
    },
    interrupt: () => log.push("interrupt"),
    respond: (id, d, f) => log.push(`respond ${id} ${d}${f ? ` "${f}"` : ""}`),
    send: (t) => log.push(`send "${t}"`),
    command: (c) => log.push(`command ${c}`),
  };
  return { target, log, state, holds: () => holds };
}

const speech = (helper: FakeHelper) => {
  helper.emit({ event: "speech-start" });
  helper.emit({ event: "speech-end", ms: 900, wav: Buffer.from("wav").toString("base64") });
};

describe("the voice loop", () => {
  it("holds Fry's next step the moment speech starts, then interrupts with the words as a message", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log, state } = fakeTarget();
    const heard: [string, VoiceIntent["kind"]][] = [];
    const voice = new VoiceControl(helper, scripted("Fry, use Porto instead"), target, { heard: (t, i) => heard.push([t, i.kind]), endSilenceMs: 500 });
    await voice.start();
    expect(helper.listening).toEqual({ source: "default", endSilenceMs: 500 });
    state.busy = true;
    helper.emit({ event: "speech-start" });
    expect(log).toEqual(["hold"]);
    helper.emit({ event: "speech-end", ms: 900, wav: "" });
    await voice["queue"];
    await tick();
    expect(log).toEqual(["hold", "interrupt", 'send "use Porto instead"', "release"]);
    expect(heard).toEqual([["Fry, use Porto instead", "message"]]);
    expect(voice.status()).toMatchObject({ on: true, mode: "wake", heard: 1, transcriber: "scripted" });
    await voice.stop();
    expect(helper.listening).toBeUndefined();
  });

  it("listens again with its name as a hint when speech to text did not know it", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log } = fakeTarget();
    const asked: (string | undefined)[] = [];
    // What whisper really writes, without the hint and with it.
    const script: [string, string][] = [
      ["Hey, Brian, what time is it?", "Hey Fry, what time is it?"],
      ["Hey Brian, call me", "Hey Brian, call me."],
      ["Fried rice is ready", "Fry rice is ready."],
      ["Hey Friday, good morning", "Hey Fry, good morning."],
      ["", "Hey Fry."],
    ];
    let at = 0;
    const hinting: Transcriber = {
      name: "x",
      hints: true,
      transcribe: async (_wav, _signal, hint) => {
        asked.push(hint);
        const [plain, hinted] = script[at]!;
        return hint ? hinted : plain;
      },
    };
    const voice = new VoiceControl(helper, hinting, target);
    await voice.start();
    for (; at < script.length; at++) {
      speech(helper);
      await voice["queue"];
    }
    expect(log).toEqual(['send "what time is it?"']);
    // Not asked again about a weekday, nor about nothing.
    expect(asked).toEqual([undefined, "Hey Fry.", undefined, "Hey Fry.", undefined, "Hey Fry.", undefined, undefined]);
  });

  it("lets the work go on when the speech was not for Fry, or was a click", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log, state } = fakeTarget();
    const voice = new VoiceControl(helper, scripted("what's for dinner"), target);
    await voice.start();
    state.busy = true;
    speech(helper);
    await voice["queue"];
    await tick();
    expect(log).toEqual(["hold", "release"]);
    helper.emit({ event: "speech-start" });
    helper.emit({ event: "speech-dropped", ms: 120 });
    expect(log).toEqual(["hold", "release", "hold", "release"]);
    expect(voice.status().heard).toBe(0);
  });

  it("answers an approval, runs live commands, arms on the wake word alone, and denies with feedback", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log, state } = fakeTarget();
    const voice = new VoiceControl(helper, scripted("Yes.", "Fry, pause", "Fry.", "open the files", "Fry, send it to Ada", "Fry, talk"), target);
    await voice.start();
    state.pending = "call-1";
    for (let i = 0; i < 2; i++) speech(helper);
    await voice["queue"];
    state.pending = undefined;
    for (let i = 0; i < 2; i++) speech(helper);
    await voice["queue"];
    expect(voice.status().armed).toBe(false);
    state.pending = "call-2";
    speech(helper);
    await voice["queue"];
    expect(log).toEqual(["respond call-1 allow", "command pause", 'send "open the files"', 'respond call-2 deny "send it to Ada"']);
  });

  it("acts on everything in open mode and on the next utterance after talk in talk mode", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log } = fakeTarget();
    const voice = new VoiceControl(helper, scripted("two", "three"), target, { mode: "talk" });
    await voice.start();
    // Not asked for, so not transcribed: the script still has "two" first.
    speech(helper);
    await voice["queue"];
    voice.talk();
    expect(voice.status().armed).toBe(true);
    speech(helper);
    await voice["queue"];
    voice.setMode("open");
    speech(helper);
    await voice["queue"];
    expect(log).toEqual(['send "two"', 'send "three"']);
  });

  it("says when speech to text fails or the microphone closes, and lets go of the hold", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target, log, state } = fakeTarget();
    const notices: string[] = [];
    const failing: Transcriber = { name: "x", transcribe: () => Promise.reject(new Error("Speech to text failed: 401")) };
    const voice = new VoiceControl(helper, failing, target, { notice: (t) => notices.push(t) });
    await voice.start();
    state.busy = true;
    speech(helper);
    await voice["queue"];
    expect(log).toEqual(["hold", "release"]);
    helper.emit({ event: "listen-ended", error: "no microphone" });
    expect(notices).toEqual(["Speech to text failed: 401", "Voice stopped: no microphone."]);
    expect(voice.status().on).toBe(false);
  });

  it("waits for a microphone that is not there yet, and for one that went away", async () => {
    const helper = new FakeHelper([mailApp()]);
    const plugged = { is: false };
    const listen = helper.listen.bind(helper);
    helper.listen = async (o) => {
      if (!plugged.is) throw new Error("There is no microphone.");
      return listen(o);
    };
    const target: VoiceTarget = { busy: () => false, pendingApproval: () => undefined, hold: () => () => {}, interrupt: () => {}, respond: () => {}, send: () => {}, command: () => {} };
    const notices: string[] = [];
    const later = () => new Promise((r) => setTimeout(r, 40));
    // Asked for once, as in /voice on: it says so and is off.
    await expect(new VoiceControl(helper, scripted(), target).start()).rejects.toThrow(/no microphone/);
    const voice = new VoiceControl(helper, scripted(), target, { reopenMs: 10, notice: (t) => notices.push(t) });
    await voice.start();
    plugged.is = true;
    await later();
    expect(helper.listening).toBeDefined();
    helper.listening = undefined;
    plugged.is = false;
    helper.emit({ event: "listen-ended", error: "the microphone went away" });
    await later();
    plugged.is = true;
    await later();
    expect(helper.listening).toBeDefined();
    expect(notices).toEqual(["There is no microphone. Fry listens as soon as there is one.", "The microphone is back.", "Voice stopped: the microphone went away. Fry listens again when it is back.", "The microphone is back."]);
    await voice.close();
    expect(helper.listening).toBeUndefined();
  });

  it("mutes listening while it reads a reply aloud", async () => {
    const helper = new FakeHelper([mailApp()]);
    const { target } = fakeTarget();
    const said: string[] = [];
    let mutedWhileSpeaking: boolean | undefined;
    const speaker = {
      say: async (t: string) => {
        mutedWhileSpeaking = helper.muted;
        said.push(t);
      },
      cancel: () => {},
    };
    const quiet = new VoiceControl(helper, scripted(), target, { speaker });
    await quiet.start();
    await quiet.speak("Not read: speak is off.");
    await quiet.stop();
    const voice = new VoiceControl(helper, scripted(), target, { speaker, speak: true });
    await voice.start();
    await voice.speak("The form is sent.");
    expect(said).toEqual(["The form is sent."]);
    expect(mutedWhileSpeaking).toBe(true);
    expect(helper.muted).toBe(false);
  });
});

describe("holding a batch (barge-in)", () => {
  it("waits between steps while held, goes on when let go, and stops when the turn is interrupted", async () => {
    const helper = new FakeHelper([mailApp()]);
    const controller = new LiveController(helper, { apps: ["geary"] });
    await controller.look("geary");
    const steps = [
      { do: "set" as const, ref: "e1", text: "ada@example.com" },
      { do: "set" as const, ref: "e2", text: "Hello" },
    ];
    let release = controller.hold();
    let done = false;
    const batch = controller.act("geary", steps).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 50));
    // The first step ran; the second waits.
    expect(done).toBe(false);
    expect(helper.apps_[0]!.controls[0]!.text).toBe("ada@example.com");
    expect(helper.apps_[0]!.controls[1]!.text).toBe("");
    release();
    expect((await batch).ok).toBe(true);
    expect(helper.apps_[0]!.controls[1]!.text).toBe("Hello");

    const abort = new AbortController();
    release = controller.hold();
    const second = controller.act("geary", [{ do: "set", ref: "e1", text: "x" }, { do: "set", ref: "e2", text: "y" }], abort.signal);
    await new Promise((r) => setTimeout(r, 50));
    abort.abort();
    const res = await second;
    expect(res.ok).toBe(false);
    expect(res.text).toContain("2. not run: interrupted");
    release();
    expect(controller.isHeld).toBe(false);
  });
});

describe("you come first (Phase 15 §15)", () => {
  const set = (heard: string[]) => {
    const helper = new FakeHelper([mailApp()]);
    const said: string[] = [];
    const sent: string[] = [];
    const target: VoiceTarget = { busy: () => false, pendingApproval: () => undefined, hold: () => () => {}, interrupt: () => {}, respond: () => {}, send: (t) => void sent.push(t), command: () => {}, vocabulary: () => "Spotify" };
    const hints: (string | undefined)[] = [];
    const transcriber: Transcriber = { name: "t", hints: true, transcribe: async (_w, _s, hint) => (hints.push(hint), heard.shift() ?? "") };
    const voice = new VoiceControl(helper, transcriber, target, { speak: true, speaker: { say: async (t) => void said.push(t), cancel: () => {} } });
    return { helper, voice, said, sent, hints };
  };
  const wav = Buffer.from("x").toString("base64");

  it("waits with its answer until the sentence is over, and keeps all of it", async () => {
    const t = set(["Fry, send the form"]);
    await t.voice.start();
    t.voice.arm(true);
    t.helper.emit({ event: "speech-start" });
    const spoken = t.voice.speak("It's ten.");
    await new Promise((r) => setTimeout(r, 250));
    expect([t.said, t.helper.muted]).toEqual([[], false]);
    t.helper.emit({ event: "speech-end", wav, ms: 1000 } as never);
    await spoken;
    expect(t.said).toEqual(["It's ten."]);
    expect(t.sent).toEqual(["send the form"]);
    // Nobody speaks now: at once.
    const t0 = Date.now();
    await t.voice.speak("And sunny.");
    expect(Date.now() - t0).toBeLessThan(80);
  });

  it("says nothing any more when it was hushed meanwhile", async () => {
    const t = set([]);
    await t.voice.start();
    t.voice.arm(true);
    t.helper.emit({ event: "speech-start" });
    const spoken = t.voice.speak("It's ten.");
    t.voice.hush();
    await spoken;
    expect(t.said).toEqual([]);
  });

  it("listens again without hints when they made it hear nothing", async () => {
    const t = set(["", "send the form"]);
    await t.voice.start();
    t.voice.arm(true);
    t.helper.emit({ event: "speech-start" });
    t.helper.emit({ event: "speech-end", wav, ms: 1000 } as never);
    await new Promise((r) => setTimeout(r, 20));
    expect([t.sent, t.hints]).toEqual([["send the form"], ["Spotify", undefined]]);
  });
});
