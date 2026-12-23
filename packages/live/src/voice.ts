import { isOneOf, language } from "./languages.js";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownWords } from "./echo.js";
import type { HelperApi, HelperEvent } from "./helper.js";
import { Mouth, type Sound } from "./mouth.js";

/**
 * Voice for Fry Live (Phase 8 §14.3). The helper listens and cuts speech into utterances;
 * this file turns them into text and decides what each one means: an answer to an approval,
 * a command for live control, a message for the model, or nothing.
 */

export type VoiceMode = "wake" | "open" | "talk";

export interface VoiceConfig {
  /** `wake` (default): only what starts with the wake word. `open`: everything. `talk`: the next utterance after the Talk hotkey. */
  mode?: VoiceMode;
  /** The word that addresses Fry in wake mode; "fry" when unset. */
  wakeWord?: string;
  /** Several names, any of which addresses Fry (Phase 10 §4). Replaces wakeWord. */
  wakeWords?: string[];
  /** Read the final text of each reply aloud with spd-say. Off when unset. */
  speak?: boolean;
  /** "default" (the default microphone), or "file:<wav>" to play a recording in real time. */
  source?: string;
  /** When the microphone goes away or is not there yet, try again this often; unset, voice ends. */
  reopenMs?: number;
  /** Silence that ends an utterance, in ms; 600 when unset. */
  endSilenceMs?: number;
  stt?: SttConfig;
}

export interface SttConfig {
  /** `api` (default): an OpenAI-compatible /audio/transcriptions. `command`: a local program. */
  backend?: "api" | "command";
  /** api: which service's key and defaults to use when no baseUrl is given. */
  provider?: "openai" | "groq";
  /** api: e.g. http://localhost:8080/v1 for a local whisper server. */
  baseUrl?: string;
  model?: string;
  /** api: the language hint, e.g. "en". */
  language?: string;
  /** command: the program and its arguments; `{file}` becomes the utterance as a WAV. */
  command?: string[];
}

export interface Transcriber {
  readonly name: string;
  /** `hint`: words that are likely, such as a name speech to text does not know. */
  transcribe(wav: Buffer, signal?: AbortSignal, hint?: string): Promise<string>;
  /** Whether it uses the hint. */
  readonly hints?: boolean;
}

const API_DEFAULTS = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-transcribe" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", model: "whisper-large-v3-turbo" },
} as const;

/** OpenAI's transcription API, or anything that speaks it (Groq, a local whisper server). */
export function apiTranscriber(opts: { provider?: "openai" | "groq"; baseUrl?: string; model?: string; language?: string; apiKey?: string; fetch?: typeof fetch }): Transcriber {
  const defaults = API_DEFAULTS[opts.provider ?? "openai"];
  const base = (opts.baseUrl ?? defaults.baseUrl).replace(/\/+$/, "");
  const model = opts.model ?? defaults.model;
  const doFetch = opts.fetch ?? fetch;
  return {
    name: `${opts.baseUrl ? base : (opts.provider ?? "openai")} ${model}`,
    async transcribe(wav, signal) {
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
      form.append("model", model);
      form.append("response_format", "json");
      if (opts.language) form.append("language", opts.language);
      const res = await doFetch(`${base}/audio/transcriptions`, {
        method: "POST",
        body: form,
        headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`Speech to text failed: ${res.status} ${(await res.text().catch(() => "")).slice(0, 200)}`);
      const body = (await res.json()) as { text?: unknown };
      return typeof body.text === "string" ? cleanTranscript(body.text) : "";
    },
  };
}

/** A local program such as whisper.cpp: `{file}` in its arguments is the WAV; its output is the text. */
export function commandTranscriber(argv: string[], opts: { timeoutMs?: number } = {}): Transcriber {
  if (argv.length === 0) throw new Error("voice.stt.command is empty.");
  return {
    name: argv[0]!,
    transcribe(wav, signal) {
      const dir = mkdtempSync(join(tmpdir(), "fry-voice-"));
      const file = join(dir, "speech.wav");
      writeFileSync(file, wav, { mode: 0o600 });
      const args = argv.slice(1).map((a) => a.replaceAll("{file}", file));
      return new Promise<string>((resolve, reject) => {
        const child = spawn(argv[0]!, args, { stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeoutMs ?? 60_000, ...(signal ? { signal } : {}) });
        let out = "";
        let err = "";
        child.stdout.on("data", (b: Buffer) => (out += b.toString()));
        child.stderr.on("data", (b: Buffer) => (err += b.toString()));
        child.on("error", reject);
        child.on("close", (code) => {
          if (code === 0) resolve(cleanTranscript(out));
          else reject(new Error(`${argv[0]} exited with ${code}: ${err.trim().split("\n").pop() ?? ""}`));
        });
      }).finally(() => rmSync(dir, { recursive: true, force: true }));
    },
  };
}

/**
 * Only the words: whisper.cpp prints "[00:00:00.000 --> 00:00:02.000]  text" lines, and marks
 * sounds that are not words as "[BLANK_AUDIO]", "(crowd chattering)", "*sighs*" or "♪".
 */
export function cleanTranscript(out: string): string {
  return out
    .split("\n")
    .map((l) =>
      l
        .replace(/^\s*\[[^\]]*-->[^\]]*\]\s*/, "")
        .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** What an utterance means. */
export type VoiceIntent =
  | { kind: "ignore"; why: "not addressed" | "empty" }
  | { kind: "wake" }
  | { kind: "approve"; decision: "allow" | "deny" }
  /** "Bye": it is to go. */
  | { kind: "dismiss" }
  | { kind: "command"; command: "pause" | "resume" | "stop" }
  | { kind: "message"; text: string };

const YES = new Set(["yes", "yeah", "yep", "allow", "allow it", "go ahead", "ok", "okay", "do it", "sure", "yes please", "approve"]);
const NO = new Set(["no", "nope", "stop", "deny", "don't", "do not", "cancel", "no thanks"]);
const COMMANDS: Record<string, "pause" | "resume" | "stop"> = {
  pause: "pause",
  wait: "pause",
  "hold on": "pause",
  resume: "resume",
  continue: "resume",
  "carry on": "resume",
  stop: "stop",
  "stop live": "stop",
};

const POLITE_BEFORE = "(?:(?:ok|okay|alright|all right|no|thanks|thank you|great|perfect|cool) )*";
const GO = "bye(?: bye)?|good ?bye|see you(?: later)?|go (?:back )?to sleep|go away|never ?mind|that's all|that is all|that will be all|good night|we're done|we are done|dismiss(?:ed)?|you can go(?: now)?|leave me alone";
/** Said to Fry, these end it too; overheard, they could be about anything. */
const GO_TO_FRY = `${GO}|that's it|nothing(?: else)?|i'm done|i am done|exit|quit|close|cancel|thanks|thank you|thank you very much`;
const HUSH = "stop|stop (?:it|that|talking|there)|be quiet|quiet|shut up|enough|hush|silence";

/** Whether these words send Fry away, or tell it to stop. `toFry`: they are certainly meant for it. */
export function dismissal(text: string, names: readonly string[], toFry: boolean): "dismiss" | "stop" | undefined {
  const plain = normalizeSpeech(text);
  if (language()) {
    const bare = plain.replace(new RegExp(`(?: (?:${names.map(normalizeSpeech).map(escaped).join("|")}))+$`, "u"), "");
    // Overheard, "gracias" is about anything.
    if (isOneOf("hush", bare)) return "stop";
    if (toFry && isOneOf("go", bare)) return "dismiss";
  }
  const after = `(?: (?:${[...names.map(normalizeSpeech).map(escaped), "now", "then", "for now", "please"].join("|")}))*`;
  if (new RegExp(`^${POLITE_BEFORE}(?:${toFry ? GO_TO_FRY : GO})${after}$`, "u").test(plain)) return "dismiss";
  return new RegExp(`^${POLITE_BEFORE}(?:${HUSH})${after}$`, "u").test(plain) ? "stop" : undefined;
}

/**
 * Whether a sentence stops in the middle: "open the", "send it to". People pause to think, and half
 * a request is easily taken for another one.
 */
export function unfinished(text: string): boolean {
  // Where a sentence stops is known for English only.
  if (/[?!]\s*$/.test(text) || language()) return false;
  const s = normalizeSpeech(text);
  return /(?:^| )(?:and|or|the|a|an|my|to|for|with|from|about|then|because|called|named|um|uh|erm|hmm)$/.test(s) ? !/(?:what|who|which|where) .*(?:for|to|with|from|about)$/.test(s) : /^(?:please |can you |could you )*(?:open|launch|search|search for|look up|set|turn|call|send|write|find|go to|remind me|tell|move|delete|create|make|change|show me|switch to)$/.test(s);
}

/** Lower case, no punctuation, single spaces: the form the word lists are in. */
export function normalizeSpeech(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Names that are also ordinary words at the start of a sentence: they count only after "hey". */
const NEEDS_HEY = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
/** What speech to text makes of a name. Taken only after "hey": on their own they are words. */
const SOUNDS_LIKE: Record<string, string[]> = { fry: ["frye", "fri", "frie", "phry", "frai", "fray", "फ्राई", "फ्राय", "फ्राइ"], jarvis: ["jervis"], edith: ["edit", "edyth"] };
const GREETING = "hey|ok|okay|hi|hello|yo";
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The names at the start of an utterance: with a greeting any spelling counts, without one only the exact name. */
function wakePattern(names: readonly string[], gap: string): RegExp {
  const known = names.map(normalizeSpeech).filter(Boolean);
  const loose = known.flatMap((n) => [n, ...(SOUNDS_LIKE[n] ?? [])]).map(escaped);
  const bare = known.filter((n) => !NEEDS_HEY.has(n)).map(escaped);
  const either = [`(?:${GREETING}${language() ? `|${language()!.greet}` : ""})${gap}+(?:${loose.join("|")})`, ...(bare.length > 0 ? [`(?:${bare.join("|")})`] : [])];
  return new RegExp(`^${gap}*(?:${either.join("|")})(?=${gap}|$)${gap}*`, "iu");
}

/** Whether an utterance begins with one of the names: the early check, before the user has finished. */
export function addressed(text: string, names: readonly string[]): boolean {
  return wakePattern(names, " ").test(normalizeSpeech(text));
}

/** What to tell speech to text about the names. */
const nameHint = (names: readonly string[]) => names.map((n) => `Hey ${n.charAt(0).toUpperCase()}${n.slice(1)}.`).join(" ");

/**
 * Listen again for a name that speech to text does not know: whisper writes "Hey Fry" as "Hey,
 * Brian" or "Keep right" more often than not. Told the name, it writes it when it was said, and
 * still "Hey Brian" when that was. It may also hear the name in near silence and in words close
 * to it, so only what has words counts, only after a greeting, and never over a weekday it heard.
 */
export async function hearName(transcriber: Transcriber, wav: Buffer, plain: string, names: readonly string[], signal?: AbortSignal): Promise<string | undefined> {
  if (!transcriber.hints) return undefined;
  const words = normalizeSpeech(plain).split(" ").filter(Boolean);
  if (words.length === 0) return undefined;
  if (words.slice(0, 2).some((w) => NEEDS_HEY.has(w) && !names.some((n) => normalizeSpeech(n) === w))) return undefined;
  const hinted = await transcriber.transcribe(wav, signal, nameHint(names));
  const greeted = new RegExp(`^(?:${GREETING}${language() ? `|${language()!.greet}` : ""}) `, "u").test(normalizeSpeech(hinted));
  return greeted && addressed(hinted, names) ? hinted : undefined;
}

/**
 * The first words of an utterance were heard as the name, but the whole of it came out as "Hey, for
 * I, what time is it?": drop what stands where the name was.
 */
function withoutMisheardName(text: string): string {
  const word = "[\\p{L}\\p{N}']+";
  const hey = new RegExp(`^[^\\p{L}\\p{N}]*(?:hey|hay|hi|ok|okay)[^\\p{L}\\p{N}]+`, "iu").exec(text);
  const rest = hey ? text.slice(hey[0].length) : text;
  const upToComma = new RegExp(`^(?:${word}\\s+){0,${hey ? 2 : 1}}${word}\\s*(?:[,.!?]\\s*|$)`, "u").exec(rest);
  if (upToComma) return rest.slice(upToComma[0].length);
  return hey ? rest.replace(new RegExp(`^${word}\\s*`, "u"), "") : rest;
}

/**
 * Decide what an utterance means.
 * - In wake mode it must start with the wake word ("Fry, …", "hey Fry …"); the word is dropped.
 *   The wake word alone arms the next utterance. While an approval waits, a bare yes or no is
 *   taken without the wake word too.
 * - In talk mode only an armed utterance counts. Open mode takes everything.
 */
export function interpretSpeech(said: string, ctx: { heardName?: boolean; mode: VoiceMode; wakeWord?: string; wakeWords?: readonly string[]; armed?: boolean; approvalPending?: boolean; awake?: boolean }): VoiceIntent {
  const names = ctx.wakeWords?.length ? ctx.wakeWords : [ctx.wakeWord ?? "fry"];
  const text = ctx.heardName && !wakePattern(names, " ").test(normalizeSpeech(said)) ? withoutMisheardName(said) : said;
  const plain = normalizeSpeech(text);
  if (!plain) return ctx.heardName && normalizeSpeech(said) ? { kind: "wake" } : { kind: "ignore", why: "empty" };
  let rest = plain;
  let addressed = ctx.mode === "open" || ctx.armed === true || ctx.heardName === true;
  const woke = wakePattern(names, " ").exec(plain);
  if (woke) {
    addressed = true;
    rest = plain.slice(woke[0].length).trim();
    if (!rest) return { kind: "wake" };
  }
  if (ctx.approvalPending && language() && isOneOf("no", rest)) return { kind: "approve", decision: "deny" };
  if (ctx.approvalPending && language() && isOneOf("yes", rest)) return { kind: "approve", decision: "allow" };
  if (ctx.approvalPending && (YES.has(rest) || NO.has(rest))) return { kind: "approve", decision: YES.has(rest) ? "allow" : "deny" };
  // While Fry is there, "bye" and "stop" need no name.
  const ends = ctx.awake !== undefined && (addressed || ctx.awake) ? dismissal(rest, names, addressed) : undefined;
  if (ends && !(ctx.approvalPending && ends === "stop")) return ends === "dismiss" ? { kind: "dismiss" } : { kind: "command", command: "stop" };
  if (!addressed) return { kind: "ignore", why: "not addressed" };
  const command = COMMANDS[rest];
  if (command && !(ctx.approvalPending && command === "stop")) return { kind: "command", command };
  // Keep the words as spoken, minus the wake word, for the model.
  const spoken = woke ? text.trim().replace(wakePattern(names, "[^\\p{L}\\p{N}]"), "") : text.trim();
  return { kind: "message", text: spoken || rest };
}

/** What the voice loop acts on: the session and live control, through the CLI. */
export interface VoiceTarget {
  /** A turn is running. */
  busy(): boolean;
  /** The call id of the approval waiting for an answer, if any. */
  pendingApproval(): string | undefined;
  /** Stop starting new actions until the returned function is called (barge-in). */
  hold(): () => void;
  /** Stop the running turn. */
  interrupt(): void;
  respond(callId: string, decision: "allow" | "deny", feedback?: string): void;
  /** A message from the user, as if typed. */
  send(text: string): void;
  /** Words said while it works. True when they were taken care of: the work goes on, and they are not sent again. */
  correct?(text: string): boolean;
  command(command: "pause" | "resume" | "stop"): void;
  /** Whether Fry is there: what ends it needs no name then. Without this, "bye" is a message like others. */
  awake?(): boolean;
  /** The user sent it away, with these words. */
  dismiss?(said?: string): void;
  /** Words that are likely now, for speech to text. */
  vocabulary?(): string;
  /** Somebody else hears the user at the moment: utterances are only kept, for when that fails. */
  elsewhere?(): boolean;
  /** The sound of a request for Fry, with the words as they were understood here. True when somebody else takes it. */
  takes?(sound: Sound, text: string): boolean;
}

export interface VoiceEvents {
  /** Speech was heard and understood as `intent`; for the transcript. */
  heard?(text: string, intent: VoiceIntent): void;
  /** Something the user should know: a transcription failed, the microphone stopped. */
  notice?(text: string): void;
  /** Fry's name was heard, perhaps before the sentence is over, or the talk key was pressed. */
  woke?(): void;
  /** Speech began, whoever it is for. */
  speechStarted?(): void;
  /** Speech started while Fry was working, and new actions were held. */
  bargeIn?(at: number): void;
  /** The user spoke over Fry, which stopped speaking. */
  interrupted?(): void;
  /** That was not the user but Fry's own voice: it was cut off in the middle of `text`. */
  mistaken?(text: string): void;
  /** The user stopped in the middle of a sentence and says nothing more. What comes next is added to it. */
  trailedOff?(text: string): void;
}

export interface VoiceStatus {
  on: boolean;
  mode: VoiceMode;
  armed: boolean;
  speaking: boolean;
  transcriber: string;
  heard: number;
  /** Milliseconds from the end of speech to its text, last utterance. */
  lastSttMs?: number;
}

/** Reads text aloud. */
export interface Speaker {
  /** The text as sound, so that Fry knows its own voice when it hears it; undefined when this voice cannot. */
  render?(text: string): Promise<Sound | undefined>;
  say(text: string): Promise<void>;
  cancel(): void;
}

export function spdSpeaker(opts: VoiceChoice = {}): Speaker {
  // spd-say counts from -100 to 100, where 0 is the usual pace.
  const rate = Math.max(-100, Math.min(100, Math.round(((opts.pace ?? 1) - 1) * 100)));
  return programSpeaker("spd-say", ["-w", "-e", ...(opts.voice ? ["-y", opts.voice] : opts.language ? ["-l", opts.language] : []), ...(rate ? ["-r", String(rate)] : [])], () => void spawn("spd-say", ["-C"], { stdio: "ignore" }).on("error", () => {}));
}

/** macOS's own voice. The text goes in on stdin, so nothing in it is read as an option. */
export function saySpeaker(opts: VoiceChoice = {}): Speaker {
  // Words a minute; without it, each voice keeps its own.
  const rate = opts.pace && opts.pace !== 1 ? ["-r", String(Math.max(90, Math.min(400, Math.round(185 * opts.pace))))] : [];
  const how = [...(opts.voice ? ["-v", opts.voice] : []), ...rate];
  return {
    ...programSpeaker("/usr/bin/say", [...how, "-f", "-"]),
    render(text) {
      const dir = mkdtempSync(join(tmpdir(), "fry-say-"));
      const file = join(dir, "said.wav");
      return new Promise<Sound | undefined>((resolve) => {
        const child = spawn("/usr/bin/say", [...how, "-o", file, "--file-format=WAVE", "--data-format=LEI16@24000", "-f", "-"], { stdio: ["pipe", "ignore", "ignore"], timeout: 20_000 });
        child.on("error", () => resolve(undefined));
        child.on("close", (code) => {
          try {
            resolve(code === 0 ? readWav(readFileSync(file)) : undefined);
          } catch {
            resolve(undefined);
          }
        });
        child.stdin.on("error", () => {});
        child.stdin.end(text);
      }).finally(() => rmSync(dir, { recursive: true, force: true }));
    },
  };
}

/** The samples of a 16-bit mono WAV file. */
export function readWav(b: Buffer): Sound | undefined {
  if (b.length < 44 || b.toString("latin1", 0, 4) !== "RIFF") return undefined;
  let rate = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString("latin1", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === "fmt ") {
      if (b.readUInt16LE(at + 10) !== 1 || b.readUInt16LE(at + 22) !== 16) return undefined;
      rate = b.readUInt32LE(at + 12);
    } else if (id === "data") return rate > 0 ? { rate, pcm: b.subarray(at + 8, Math.min(b.length, at + 8 + size) & ~1) } : undefined;
    at += 8 + size + (size & 1);
  }
  return undefined;
}

/** Windows' voice without the driver, for trying voices out in setup. */
export function windowsSpeaker(opts: VoiceChoice = {}): Speaker {
  const script = "$i = [Console]::In.ReadToEnd() | ConvertFrom-Json; Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; if ($i.voice) { try { $s.SelectVoice($i.voice) } catch {} }; $s.Rate = $i.rate; $s.Speak($i.text)";
  return programSpeaker("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], undefined, (text) => JSON.stringify({ text, voice: opts.voice, rate: windowsRate(opts.pace) }));
}

/** Windows counts from -10 to 10; its usual pace is slow, so 1 means a little over it. */
const windowsRate = (pace = 1) => Math.max(-10, Math.min(10, Math.round(1 + (pace - 1) * 10)));

function programSpeaker(file: string, args: string[], onCancel?: () => void, input: (text: string) => string = (t) => t): Speaker {
  let child: ReturnType<typeof spawn> | undefined;
  return {
    say(text) {
      return new Promise<void>((resolve) => {
        child = spawn(file, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
        child.on("error", () => resolve());
        child.on("close", () => resolve());
        child.stdin?.on("error", () => {});
        child.stdin?.end(input(text));
      });
    },
    cancel() {
      child?.kill();
      onCancel?.();
    },
  };
}

export interface VoiceChoice {
  /** A voice of the system, by its name; its own choice when unset. */
  voice?: string;
  /** 1 is the voice's own pace. */
  pace?: number;
  /** Two letters, when no voice was chosen. macOS and Windows need a voice for that. */
  language?: string;
}

/** The system's speech on this computer. */
export function systemSpeaker(helper?: HelperApi, opts: VoiceChoice = {}): Speaker {
  // On Windows the driver has the voice: starting a program for each sentence takes a second there.
  const how = { ...(opts.voice ? { voice: opts.voice } : {}), rate: windowsRate(opts.pace) };
  if (process.platform === "win32" && helper?.say) return { render: async (text) => {
    const made = await helper.synth?.(text, how).catch(() => undefined);
    return made && { pcm: Buffer.from(made.pcm, "base64"), rate: made.rate };
  }, say: async (text) => void (await helper.say!(text, how).catch(() => {})), cancel: () => void helper.hush?.().catch(() => {}) };
  return process.platform === "win32" ? windowsSpeaker(opts) : process.platform === "darwin" ? saySpeaker(opts) : spdSpeaker(opts);
}

export interface SystemVoice {
  name: string;
  about: string;
}

/** Voices made for fun, and old ones that sound like a robot. */
const ODD_VOICES = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|pipe organ|princess|ralph|superstar|trinoids|whisper|wobble|zarvox|agnes|bruce|vicki|victoria|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;
const PLACES: Record<string, string> = { US: "American", GB: "British", AU: "Australian", IN: "Indian", IE: "Irish", ZA: "South African", CA: "Canadian", NZ: "New Zealand" };

/** Voices of one language from `say -v ?`: the most natural ones first. */
export function macVoices(listing: string, lang = "en"): SystemVoice[] {
  const found = listing.split("\n").flatMap((line) => {
    const m = new RegExp(`^(.+?)\\s+${lang}[_-](?:[A-Za-z]{4}[_-])?([A-Z]{2})\\S*\\s+#`).exec(line);
    if (!m || ODD_VOICES.test(m[1]!)) return [];
    const grade = /\(premium\)/i.test(m[1]!) ? 0 : /\(enhanced\)/i.test(m[1]!) ? 1 : /^siri/i.test(m[1]!) ? 0 : 2;
    return [{ name: m[1]!, grade, about: `${PLACES[m[2]!] ?? m[2]!}${grade === 0 ? ", very natural" : grade === 1 ? ", natural" : ""}` }];
  });
  return found.sort((a, b) => a.grade - b.grade || Number(b.about.startsWith("American")) - Number(a.about.startsWith("American")) || a.name.localeCompare(b.name)).map(({ name, about }) => ({ name, about }));
}

/** Voices of one language from `spd-say -L`, without the hundred variants of each. */
export function speechDispatcherVoices(listing: string, lang = "en"): SystemVoice[] {
  const common = (v: SystemVoice) => ["en-us", "en-gb"].indexOf(v.about.toLowerCase()) >>> 0;
  return listing.split("\n").flatMap((line) => {
    const m = new RegExp(`^\\s*(.+?)\\s{2,}(${lang}(?:[-_]\\S+)?)\\s+(\\S+)\\s*$`, "i").exec(line);
    return m && /^none$/i.test(m[3]!) ? [{ name: m[1]!, about: m[2]! }] : [];
  }).sort((a, b) => common(a) - common(b));
}

/** The voices to choose from; none when the system does not tell. */
export async function systemVoices(lang = "en"): Promise<SystemVoice[]> {
  const run = (file: string, args: string[]) => new Promise<string>((resolve) => execFile(file, args, { timeout: 10_000, windowsHide: true, maxBuffer: 8 << 20 }, (_e, stdout) => resolve(stdout ?? "")));
  if (process.platform === "darwin") return macVoices(await run("/usr/bin/say", ["-v", "?"]), lang);
  if (process.platform === "linux") return speechDispatcherVoices(await run("spd-say", ["-L"]), lang);
  if (process.platform !== "win32") return [];
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture.Name }"]);
  return out.split(/\r?\n/).flatMap((l) => {
    const [name, place = ""] = l.trim().split("|");
    return name && place.toLowerCase().startsWith(lang) ? [{ name, about: PLACES[place.slice(3).toUpperCase()] ?? place }] : [];
  });
}

/** Spoken text, shortened: code blocks and links are not read aloud. */
export function speakable(text: string, max = 600): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " (code) ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[*_#>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > max ? `${plain.slice(0, max).replace(/\s+\S*$/, "")}…` : plain;
}

/** How long Fry waits with its own words while the user speaks to it, and while it is not known to whom. */
const FINISH_MS = 12_000;
const MAYBE_MS = 2500;
/** Speech that begins this soon after the last is more of the same sentence. */
const GOES_ON_MS = 900;
/** How long to wait for the rest of a sentence before asking for it. */
const TRAIL_MS = 3500;

/**
 * The voice loop (§14.3). Speech while Fry works holds its next action at once (barge-in);
 * when the words are in, they answer an approval, run a live command, become a message that
 * stops the turn and starts the next, or, if they were not for Fry, let the work go on.
 */
export class VoiceControl {
  private mode: VoiceMode;
  private armed = false;
  private on = false;
  private release: (() => void) | undefined;
  private heardCount = 0;
  private lastSttMs: number | undefined;
  private speaking = false;
  /** The early check found the name in the utterance now being heard. */
  private heardName = false;
  private offEvents: (() => void) | undefined;
  private again: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private readonly abort = new AbortController();
  /** What it speaks through, where the driver can be spoken over. */
  readonly mouth: Mouth | undefined;
  /** What Fry was saying when it was cut off. */
  private cut: string | undefined;
  /** The beginning of a sentence that goes on in the next utterance. */
  private carry: string | undefined;
  private trailing: NodeJS.Timeout | undefined;
  /** When speech last ended, and whether more began right after it. */
  private endedAt = 0;
  private goesOn = false;
  /** The user is in the middle of an utterance. */
  private talking = false;
  private talkingEnds: (() => void) | undefined;
  /** Silence was asked for before it began to speak. */
  private hushed = false;
  /** What somebody else is hearing, for when they fail. */
  private skipped: Buffer | undefined;

  constructor(
    private readonly helper: HelperApi,
    private readonly transcriber: Transcriber,
    private readonly target: VoiceTarget,
    private readonly opts: VoiceConfig & VoiceEvents & { speaker?: Speaker; partialMs?: number } = {},
  ) {
    this.mode = opts.mode ?? "wake";
    this.mouth = opts.interrupted && Mouth.fits(helper) ? new Mouth(helper, () => this.spokenOver()) : undefined;
  }

  async start(): Promise<void> {
    if (this.on) return;
    this.offEvents ??= this.helper.onEvent((e) => this.event(e));
    try {
      await this.open();
    } catch (e) {
      if (!this.opts.reopenMs) {
        this.offEvents();
        this.offEvents = undefined;
        throw e;
      }
      this.opts.notice?.(`${e instanceof Error ? e.message : String(e)} Fry listens as soon as there is one.`);
      this.reopen();
    }
  }

  /** Try the microphone again until it is there: a headset comes and goes. */
  private reopen(): void {
    clearTimeout(this.again);
    this.again = setTimeout(() => {
      this.open().then(
        () => this.opts.notice?.("The microphone is back."),
        () => this.offEvents && this.reopen(),
      );
    }, this.opts.reopenMs);
    this.again.unref();
  }

  private async open(): Promise<void> {
    await this.helper.listen({ source: this.opts.source ?? "default", ...(this.opts.endSilenceMs ? { endSilenceMs: this.opts.endSilenceMs } : {}), ...(this.opts.partialMs ? { partialMs: this.opts.partialMs } : {}) });
    // Closed while it was opening.
    if (!this.offEvents) return void (await this.helper.unlisten().catch(() => {}));
    this.on = true;
    this.talks(false);
  }

  async stop(): Promise<void> {
    clearTimeout(this.again);
    if (!this.on && !this.offEvents) return;
    this.on = false;
    this.offEvents?.();
    this.offEvents = undefined;
    this.letGo();
    clearTimeout(this.trailing);
    this.hush();
    await this.helper.unlisten().catch(() => {});
  }

  async close(): Promise<void> {
    this.abort.abort();
    await this.stop();
    this.mouth?.close();
  }

  /** Stop speaking, at once. */
  hush(): void {
    this.hushed = true;
    this.talks(false);
    this.opts.speaker?.cancel();
    void this.mouth?.stop();
  }

  /** The user spoke while Fry did. What they say is for Fry. */
  private spokenOver(): void {
    this.opts.speaker?.cancel();
    this.cut = this.saying;
    this.armed = true;
    this.opts.interrupted?.();
  }

  /** What is being said now. */
  private saying: string | undefined;

  setMode(mode: VoiceMode): void {
    this.mode = mode;
    this.armed = false;
  }

  /** The Talk hotkey or /voice talk: the next utterance is for Fry. */
  talk(): void {
    this.armed = true;
    if (this.speaking) this.hush();
    this.opts.woke?.();
  }

  /** Whether the next utterance is for Fry without its name: after a reply, and while it asks. */
  arm(on: boolean): void {
    this.armed = on;
    if (!on) this.forget();
  }

  /** The beginning of a sentence no longer counts. */
  private forget(): void {
    clearTimeout(this.trailing);
    this.carry = undefined;
  }

  /** What somebody else heard was understood: it is not needed here any more. */
  taken(): void {
    this.skipped = undefined;
  }

  /** Who was to hear the last utterance could not: understand it here. */
  takeBack(): void {
    const wav = this.skipped;
    this.skipped = undefined;
    if (!wav) return;
    this.armed = true;
    this.queue = this.queue.then(() => this.utterance(wav)).catch(() => {});
  }

  private get names(): readonly string[] {
    return this.opts.wakeWords?.length ? this.opts.wakeWords : [this.opts.wakeWord ?? "fry"];
  }

  status(): VoiceStatus {
    return {
      on: this.on,
      mode: this.mode,
      armed: this.armed,
      speaking: this.speaking,
      transcriber: this.transcriber.name,
      heard: this.heardCount,
      ...(this.lastSttMs !== undefined ? { lastSttMs: this.lastSttMs } : {}),
    };
  }

  /** Read a reply aloud, if speaking is on. Listening is muted meanwhile. */
  async speak(text: string): Promise<void> {
    const speaker = this.opts.speaker;
    if (!this.opts.speak || !speaker || !(this.on || (this.opts.reopenMs && this.offEvents))) return;
    const words = speakable(text);
    if (!words) return;
    this.speaking = true;
    this.hushed = false;
    this.saying = words;
    this.cut = undefined;
    try {
      if (this.mouth) await this.speakOpenly(this.mouth, speaker, words);
      else {
        await this.letFinish();
        if (this.hushed) return;
        await this.helper.mute(true).catch(() => {});
        await speaker.say(words);
      }
    } finally {
      this.speaking = false;
      this.saying = undefined;
      if (!this.mouth) await this.helper.mute(false).catch(() => {});
    }
  }

  /** Speak so that the user can speak over it. */
  private async speakOpenly(mouth: Mouth, speaker: Speaker, words: string): Promise<void> {
    const sound = await speaker.render?.(words);
    await this.letFinish();
    // Hushed while the sound was made.
    if (!this.speaking || this.hushed) return;
    await mouth.begin(sound !== undefined);
    if (sound) {
      mouth.push(sound);
      await mouth.end();
    } else {
      await speaker.say(words);
      await mouth.end();
    }
  }

  private talks(on: boolean): void {
    this.talking = on;
    if (on) return;
    this.talkingEnds?.();
    this.talkingEnds = undefined;
  }

  /**
   * The user comes first: speaking closes the microphone, and what they are saying would lose its middle.
   * Talk that is not known to be for Fry, such as a television, keeps it waiting only for a moment.
   */
  private async letFinish(): Promise<void> {
    const t0 = Date.now();
    while (this.talking && !this.hushed && Date.now() - t0 < (this.armed || this.heardName ? FINISH_MS : MAYBE_MS)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.talkingEnds = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
    // Once the microphone is closed, nobody tells that they ended.
    this.talking = false;
  }

  private letGo(): void {
    const r = this.release;
    this.release = undefined;
    r?.();
  }

  private event(e: HelperEvent): void {
    if (e.event === "speech-start") {
      this.talks(true);
      this.heardName = false;
      this.goesOn = Date.now() - this.endedAt < GOES_ON_MS;
      clearTimeout(this.trailing);
      this.opts.speechStarted?.();
      // Hold before the words are known: the next action waits, at most until they are.
      if (this.target.busy() && !this.release) {
        this.release = this.target.hold();
        this.opts.bargeIn?.(Date.now());
      }
    } else if (e.event === "speech-partial") {
      if (this.mode !== "wake" || this.armed || this.target.elsewhere?.()) return;
      const wav = Buffer.from(e.wav, "base64");
      this.queue = this.queue.then(() => this.early(wav)).catch(() => {});
    } else if (e.event === "speech-dropped") {
      this.talks(false);
      this.goesOn = false;
      this.letGo();
      // It was not more of the sentence.
      if (this.carry !== undefined) this.queue = this.queue.then(() => this.act({ kind: "message", text: this.carry ?? "" })).catch(() => {});
    } else if (e.event === "speech-end") {
      this.talks(false);
      this.endedAt = Date.now();
      this.goesOn = false;
      const wav = Buffer.from(e.wav, "base64");
      // One utterance at a time, in order.
      this.queue = this.queue.then(() => this.utterance(wav)).catch(() => {});
    } else if (e.event === "listen-ended") {
      this.talks(false);
      if (this.on) {
        this.on = false;
        this.letGo();
        // A recording that was played to its end is not a microphone that went away.
        const back = this.opts.reopenMs !== undefined && !this.opts.source?.startsWith("file:");
        this.opts.notice?.(`Voice stopped${e.error ? `: ${e.error}` : ": the microphone closed"}.${back ? " Fry listens again when it is back." : ""}`);
        if (back) this.reopen();
      }
    }
  }

  /** The start of an utterance still going on: only whether it begins with the name. */
  private async early(wav: Buffer): Promise<void> {
    const plain = await this.transcriber.transcribe(wav, this.abort.signal);
    if (!addressed(plain, this.names) && !(await hearName(this.transcriber, wav, plain, this.names, this.abort.signal))) return;
    this.heardName = true;
    this.opts.woke?.();
  }

  private async utterance(wav: Buffer): Promise<void> {
    if (this.target.elsewhere?.()) {
      this.skipped = wav;
      this.heardName = false;
      this.letGo();
      return;
    }
    // In talk mode what was not asked for is not even transcribed: speech to text may be a cloud service.
    if (this.mode === "talk" && !this.armed && this.target.pendingApproval() === undefined) {
      this.letGo();
      return;
    }
    const t0 = Date.now();
    let text: string;
    try {
      // For Fry, and Fry knows which words are likely. Not for the rest: hints make speech to text hear them everywhere.
      const likely = (this.armed || this.heardName) && this.transcriber.hints ? this.target.vocabulary?.() : undefined;
      text = await this.transcriber.transcribe(wav, this.abort.signal, likely || undefined);
      // Hints sometimes make speech to text hear nothing at all.
      if (likely && !text.trim()) text = await this.transcriber.transcribe(wav, this.abort.signal);
      // Only what would be ignored is listened to again. With the name in it, the rest is easier to take apart too.
      if (this.mode === "wake" && !this.armed && this.target.pendingApproval() === undefined && !addressed(text, this.names)) text = (await hearName(this.transcriber, wav, text, this.names, this.abort.signal)) ?? text;
    } catch (error) {
      this.letGo();
      this.opts.notice?.(error instanceof Error ? error.message : String(error));
      return;
    }
    this.lastSttMs = Date.now() - t0;
    const pending = this.target.pendingApproval();
    const cut = this.cut;
    this.cut = undefined;
    if (cut && ownWords(text, cut) && !dismissal(text, this.names, true)) {
      this.armed = false;
      this.letGo();
      this.opts.mistaken?.(cut);
      return;
    }
    const intent = interpretSpeech(text, { mode: this.mode, wakeWords: this.names, armed: this.armed, heardName: this.heardName, approvalPending: pending !== undefined, ...(this.target.awake ? { awake: this.target.awake() } : {}) });
    if (intent.kind !== "ignore") this.heardCount++;
    if (text.trim()) this.opts.heard?.(text, intent);
    this.heardName = false;
    if (intent.kind === "wake") {
      this.armed = true;
      this.opts.woke?.();
      this.letGo();
      return;
    }
    const sound = intent.kind === "message" && !pending && this.target.takes ? readWav(wav) : undefined;
    if (sound && intent.kind === "message" && this.target.takes!(sound, intent.text)) {
      this.skipped = wav;
      this.forget();
      this.letGo();
      return;
    }
    if (this.opts.trailedOff && !pending && intent.kind === "message") {
      const text = this.carry !== undefined ? `${this.carry} ${intent.text}` : intent.text;
      const middle = unfinished(text);
      // The user is still speaking, or stopped to think: wait for the rest.
      if (middle || this.goesOn) {
        this.carry = text;
        this.armed = true;
        if (middle && !this.goesOn) this.trailing = setTimeout(() => this.opts.trailedOff?.(text), TRAIL_MS);
        this.letGo();
        return;
      }
      intent.text = text;
    }
    this.act(intent, text);
  }

  private act(intent: VoiceIntent, said?: string): void {
    const pending = this.target.pendingApproval();
    this.forget();
    if (intent.kind !== "ignore") this.armed = false;
    switch (intent.kind) {
      case "dismiss":
        this.target.dismiss?.(said);
        break;
      case "ignore":
        break;
      case "approve":
        if (pending) this.target.respond(pending, intent.decision);
        break;
      case "command":
        this.target.command(intent.command);
        break;
      case "message":
        if (pending) {
          // As typing does: the request is denied and the words go to the model.
          this.target.respond(pending, "deny", intent.text);
        } else {
          if (this.target.busy()) {
            if (this.target.correct?.(intent.text)) break;
            this.target.interrupt();
          }
          this.target.send(intent.text);
        }
        break;
    }
    this.letGo();
  }
}
