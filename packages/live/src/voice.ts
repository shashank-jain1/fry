import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelperApi, HelperEvent } from "./helper.js";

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

/** Lower case, no punctuation, single spaces: the form the word lists are in. */
export function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Names that are also ordinary words at the start of a sentence: they count only after "hey". */
const NEEDS_HEY = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]);
/** What speech to text makes of a name. Taken only after "hey": on their own they are words. */
const SOUNDS_LIKE: Record<string, string[]> = { fry: ["frye", "fri", "frie", "phry"], jarvis: ["jervis"], edith: ["edit", "edyth"] };
const GREETING = "hey|ok|okay|hi|hello|yo";
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The names at the start of an utterance: with a greeting any spelling counts, without one only the exact name. */
function wakePattern(names: readonly string[], gap: string): RegExp {
  const known = names.map(normalizeSpeech).filter(Boolean);
  const loose = known.flatMap((n) => [n, ...(SOUNDS_LIKE[n] ?? [])]).map(escaped);
  const bare = known.filter((n) => !NEEDS_HEY.has(n)).map(escaped);
  const either = [`(?:${GREETING})${gap}+(?:${loose.join("|")})`, ...(bare.length > 0 ? [`(?:${bare.join("|")})`] : [])];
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
  const greeted = new RegExp(`^(?:${GREETING}) `, "u").test(normalizeSpeech(hinted));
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
export function interpretSpeech(said: string, ctx: { heardName?: boolean; mode: VoiceMode; wakeWord?: string; wakeWords?: readonly string[]; armed?: boolean; approvalPending?: boolean }): VoiceIntent {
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
  if (ctx.approvalPending && (YES.has(rest) || NO.has(rest))) return { kind: "approve", decision: YES.has(rest) ? "allow" : "deny" };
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
  command(command: "pause" | "resume" | "stop"): void;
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

/** Reads text aloud; listening is muted meanwhile so Fry does not hear itself. */
export interface Speaker {
  say(text: string): Promise<void>;
  cancel(): void;
}

export function spdSpeaker(opts: VoiceChoice = {}): Speaker {
  // spd-say counts from -100 to 100, where 0 is the usual pace.
  const rate = Math.max(-100, Math.min(100, Math.round(((opts.pace ?? 1) - 1) * 100)));
  return programSpeaker("spd-say", ["-w", "-e", ...(opts.voice ? ["-y", opts.voice] : []), ...(rate ? ["-r", String(rate)] : [])], () => void spawn("spd-say", ["-C"], { stdio: "ignore" }).on("error", () => {}));
}

/** macOS's own voice. The text goes in on stdin, so nothing in it is read as an option. */
export function saySpeaker(opts: VoiceChoice = {}): Speaker {
  // Words a minute; without it, each voice keeps its own.
  const rate = opts.pace && opts.pace !== 1 ? ["-r", String(Math.max(90, Math.min(400, Math.round(185 * opts.pace))))] : [];
  return programSpeaker("/usr/bin/say", [...(opts.voice ? ["-v", opts.voice] : []), ...rate, "-f", "-"]);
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
}

/** The system's speech on this computer. */
export function systemSpeaker(helper?: HelperApi, opts: VoiceChoice = {}): Speaker {
  // On Windows the driver has the voice: starting a program for each sentence takes a second there.
  if (process.platform === "win32" && helper?.say) return { say: async (text) => void (await helper.say!(text, { ...(opts.voice ? { voice: opts.voice } : {}), rate: windowsRate(opts.pace) }).catch(() => {})), cancel: () => void helper.hush?.().catch(() => {}) };
  return process.platform === "win32" ? windowsSpeaker(opts) : process.platform === "darwin" ? saySpeaker(opts) : spdSpeaker(opts);
}

export interface SystemVoice {
  name: string;
  about: string;
}

/** Voices made for fun, and old ones that sound like a robot. */
const ODD_VOICES = /^(albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|fred|good news|hysterical|jester|junior|kathy|organ|pipe organ|princess|ralph|superstar|trinoids|whisper|wobble|zarvox|agnes|bruce|vicki|victoria|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i;
const PLACES: Record<string, string> = { US: "American", GB: "British", AU: "Australian", IN: "Indian", IE: "Irish", ZA: "South African", CA: "Canadian", NZ: "New Zealand" };

/** English voices from `say -v ?`: the most natural ones first. */
export function macVoices(listing: string): SystemVoice[] {
  const found = listing.split("\n").flatMap((line) => {
    const m = /^(.+?)\s+en[_-](?:[A-Za-z]{4}[_-])?([A-Z]{2})\S*\s+#/.exec(line);
    if (!m || ODD_VOICES.test(m[1]!)) return [];
    const grade = /\(premium\)/i.test(m[1]!) ? 0 : /\(enhanced\)/i.test(m[1]!) ? 1 : /^siri/i.test(m[1]!) ? 0 : 2;
    return [{ name: m[1]!, grade, about: `${PLACES[m[2]!] ?? m[2]!}${grade === 0 ? ", very natural" : grade === 1 ? ", natural" : ""}` }];
  });
  return found.sort((a, b) => a.grade - b.grade || Number(b.about.startsWith("American")) - Number(a.about.startsWith("American")) || a.name.localeCompare(b.name)).map(({ name, about }) => ({ name, about }));
}

/** English voices from `spd-say -L`, without the hundred variants of each. */
export function speechDispatcherVoices(listing: string): SystemVoice[] {
  const common = (v: SystemVoice) => ["en-us", "en-gb"].indexOf(v.about.toLowerCase()) >>> 0;
  return listing.split("\n").flatMap((line) => {
    const m = /^\s*(.+?)\s{2,}(en(?:[-_]\S+)?)\s+(\S+)\s*$/i.exec(line);
    return m && /^none$/i.test(m[3]!) ? [{ name: m[1]!, about: m[2]! }] : [];
  }).sort((a, b) => common(a) - common(b));
}

/** The voices to choose from; none when the system does not tell. */
export async function systemVoices(): Promise<SystemVoice[]> {
  const run = (file: string, args: string[]) => new Promise<string>((resolve) => execFile(file, args, { timeout: 10_000, windowsHide: true, maxBuffer: 8 << 20 }, (_e, stdout) => resolve(stdout ?? "")));
  if (process.platform === "darwin") return macVoices(await run("/usr/bin/say", ["-v", "?"]));
  if (process.platform === "linux") return speechDispatcherVoices(await run("spd-say", ["-L"]));
  if (process.platform !== "win32") return [];
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name + '|' + $_.VoiceInfo.Culture.Name }"]);
  return out.split(/\r?\n/).flatMap((l) => {
    const [name, lang = ""] = l.trim().split("|");
    return name && /^en/i.test(lang) ? [{ name, about: PLACES[lang.slice(3).toUpperCase()] ?? lang }] : [];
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

  constructor(
    private readonly helper: HelperApi,
    private readonly transcriber: Transcriber,
    private readonly target: VoiceTarget,
    private readonly opts: VoiceConfig & VoiceEvents & { speaker?: Speaker; partialMs?: number } = {},
  ) {
    this.mode = opts.mode ?? "wake";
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
  }

  async stop(): Promise<void> {
    clearTimeout(this.again);
    if (!this.on && !this.offEvents) return;
    this.on = false;
    this.offEvents?.();
    this.offEvents = undefined;
    this.letGo();
    this.opts.speaker?.cancel();
    await this.helper.unlisten().catch(() => {});
  }

  close(): Promise<void> {
    this.abort.abort();
    return this.stop();
  }

  setMode(mode: VoiceMode): void {
    this.mode = mode;
    this.armed = false;
  }

  /** The Talk hotkey or /voice talk: the next utterance is for Fry. */
  talk(): void {
    this.armed = true;
    if (this.speaking) this.opts.speaker?.cancel();
    this.opts.woke?.();
  }

  /** Whether the next utterance is for Fry without its name: after a reply, and while it asks. */
  arm(on: boolean): void {
    this.armed = on;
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
    await this.helper.mute(true).catch(() => {});
    try {
      await speaker.say(words);
    } finally {
      this.speaking = false;
      await this.helper.mute(false).catch(() => {});
    }
  }

  private letGo(): void {
    const r = this.release;
    this.release = undefined;
    r?.();
  }

  private event(e: HelperEvent): void {
    if (e.event === "speech-start") {
      this.heardName = false;
      this.opts.speechStarted?.();
      // Hold before the words are known: the next action waits, at most until they are.
      if (this.target.busy() && !this.release) {
        this.release = this.target.hold();
        this.opts.bargeIn?.(Date.now());
      }
    } else if (e.event === "speech-partial") {
      if (this.mode !== "wake" || this.armed) return;
      const wav = Buffer.from(e.wav, "base64");
      this.queue = this.queue.then(() => this.early(wav)).catch(() => {});
    } else if (e.event === "speech-dropped") {
      this.letGo();
    } else if (e.event === "speech-end") {
      const wav = Buffer.from(e.wav, "base64");
      // One utterance at a time, in order.
      this.queue = this.queue.then(() => this.utterance(wav)).catch(() => {});
    } else if (e.event === "listen-ended") {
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
    // In talk mode what was not asked for is not even transcribed: speech to text may be a cloud service.
    if (this.mode === "talk" && !this.armed && this.target.pendingApproval() === undefined) {
      this.letGo();
      return;
    }
    const t0 = Date.now();
    let text: string;
    try {
      text = await this.transcriber.transcribe(wav, this.abort.signal);
      // Only what would be ignored is listened to again. With the name in it, the rest is easier to take apart too.
      if (this.mode === "wake" && !this.armed && this.target.pendingApproval() === undefined && !addressed(text, this.names)) text = (await hearName(this.transcriber, wav, text, this.names, this.abort.signal)) ?? text;
    } catch (error) {
      this.letGo();
      this.opts.notice?.(error instanceof Error ? error.message : String(error));
      return;
    }
    this.lastSttMs = Date.now() - t0;
    const pending = this.target.pendingApproval();
    const intent = interpretSpeech(text, { mode: this.mode, wakeWords: this.names, armed: this.armed, heardName: this.heardName, approvalPending: pending !== undefined });
    if (intent.kind !== "ignore") this.heardCount++;
    if (text.trim()) this.opts.heard?.(text, intent);
    this.heardName = false;
    if (intent.kind === "wake") {
      this.armed = true;
      this.opts.woke?.();
      this.letGo();
      return;
    }
    if (intent.kind !== "ignore") this.armed = false;
    switch (intent.kind) {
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
          if (this.target.busy()) this.target.interrupt();
          this.target.send(intent.text);
        }
        break;
    }
    this.letGo();
  }
}
