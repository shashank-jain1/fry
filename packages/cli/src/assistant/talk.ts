import { dismissal, type Mouth } from "@fry/live";
import { GEMINI_RATE, type GeminiCall, GeminiLive, type GeminiOptions, type GeminiTool } from "./gemini-live.js";
import { asksSomething, isCommand } from "./words.js";

/**
 * Talking with Gemini Live (hey-fry-2.md §4). It hears the user directly, answers in its own voice
 * and calls Fry's tools; Fry decides what is done, what is asked first, and what is said at all.
 * Sound leaves this computer only between Fry's name and the end of the conversation, and not
 * while Fry asks whether it may do something: that answer is understood here, so that a yes is
 * always the user's and never the model's.
 */

export interface Handled {
  /** For the model. */
  result: string;
  /** Whether the user is to hear about it. */
  speak: boolean;
  /** For the screen. */
  show?: string;
}

export interface TalkHost {
  names: readonly string[];
  /** Say something after everything that was done, too. */
  always: boolean;
  /** Whether it has a voice at all; without one, what it says is shown. */
  aloud: boolean;
  call(name: string, args: Record<string, unknown>, said: string): Promise<Handled>;
  /** Fry waits for an answer to its own question. */
  waiting(): boolean;
  /** The user's words, once they are all there. */
  heard(text: string): void;
  state(state: "listening" | "working" | "speaking", text?: string): void;
  /** The model began to do or answer it: nobody else needs to understand these words. */
  taken(): void;
  /** It has done what was asked, or answered. */
  done(show?: string): void;
  /** A result the user is to hear, with no model left to say it. */
  undelivered(result: string): void;
  dismiss(): void;
  stop(): void;
  /** It cannot be reached: this computer understands the user instead. */
  failed(problem: string): void;
  log(line: string): void;
}

export type TalkOptions = Omit<GeminiOptions, "instructions" | "vocabulary" | "resume" | "tools"> & {
  instructions(): string;
  vocabulary(): readonly string[];
  tools: readonly GeminiTool[];
};

/** Asleep for this long, the connection ends. It costs nothing until then, and the next request starts at once. */
const LINGER_MS = 100_000;
/** Google closes a connection that says nothing for two minutes. */
const ALIVE_MS = 40_000;
/** Words that come in pieces are complete after this long without another. */
const WHOLE_MS = 450;
/** How long the sound of an answer may wait for what the user said to be known. */
const HOLD_MS = 600;
/** After this long without a word, the next one begins another sentence. */
const APART_MS = 1200;

export class Talk {
  private live: GeminiLive | undefined;
  private connecting: Promise<void> | undefined;
  private active_ = false;
  private resume: string | undefined;
  private linger: NodeJS.Timeout | undefined;
  private alive: NodeJS.Timeout | undefined;
  /** What the user said since the model last spoke. */
  private words = "";
  private fresh = true;
  private lastPiece = 0;
  /** Fry's own question is being answered: the model hears nothing. */
  private deaf = false;
  private whole: NodeJS.Timeout | undefined;
  /** What the model is saying. */
  private saying = "";
  private held: Buffer[] = [];
  private holding: NodeJS.Timeout | undefined;
  private turn: "new" | "hold" | "play" | "drop" = "new";
  /** The model called a tool for what was said last. */
  private acted = false;
  /** The next turn answers a tool's result. */
  private expected = false;
  private readonly running = new Set<string>();
  /** The sentence the host has heard. */
  private told = "";

  constructor(
    private readonly opts: TalkOptions,
    private readonly mouth: Mouth,
    private readonly host: TalkHost,
  ) {}

  /** Whether it is hearing the user now. */
  get active(): boolean {
    return this.active_;
  }

  /** Whether something the model asked for is being done. */
  get busy(): boolean {
    return this.running.size > 0;
  }

  /** Fry's name was heard: from here on, the user talks to the model. `said`: what they said already, when it is over. */
  begin(said?: Buffer): void {
    clearTimeout(this.linger);
    if (this.active_) return;
    this.active_ = true;
    this.fresh = true;
    this.lastPiece = 0;
    const live = this.connection();
    if (said) {
      live.sound(said);
      // A little silence, so that it knows the sentence is over.
      live.sound(Buffer.alloc(16_000 * 2));
    }
    void this.mouth.listen((pcm) => this.hears(pcm), said ? 0 : 400);
  }

  private hears(pcm: Buffer): void {
    const deaf = this.host.waiting();
    if (deaf && !this.deaf) this.live?.soundEnds();
    this.deaf = deaf;
    if (!deaf) this.live?.sound(pcm);
  }

  /** Stop hearing the user. The connection stays a while, for the next request. */
  pause(): void {
    clearTimeout(this.whole);
    clearTimeout(this.holding);
    this.held = [];
    if (!this.active_) return;
    this.active_ = false;
    void this.mouth.listen(undefined);
    this.live?.soundEnds();
    clearTimeout(this.linger);
    this.linger = setTimeout(() => (this.busy ? undefined : this.hangUp()), LINGER_MS);
    this.linger.unref();
  }

  /** Whatever the model is saying or about to say is not wanted. */
  silence(): void {
    this.held = [];
    clearTimeout(this.holding);
    if (this.turn !== "new") this.turn = "drop";
  }

  close(): void {
    this.pause();
    clearTimeout(this.linger);
    this.hangUp();
  }

  private hangUp(): void {
    clearInterval(this.alive);
    this.resume = this.live?.resumeWith ?? this.resume;
    this.live?.close();
    this.live = undefined;
    this.turn = "new";
  }

  private connection(): GeminiLive {
    if (this.live && (this.live.open || this.connecting) && !this.live.old) return this.live;
    this.hangUp();
    const { instructions, vocabulary, tools, ...rest } = this.opts;
    const live = new GeminiLive(
      { ...rest, instructions: instructions(), vocabulary: vocabulary(), tools, ...(this.resume ? { resume: this.resume } : {}) },
      {
        sound: (pcm) => this.sound(pcm),
        heard: (t) => this.heard(t),
        said: (t) => this.said(t),
        call: (calls) => void this.calls(live, calls),
        cancelled: (ids) => ids.forEach((id) => this.running.delete(id)),
        interrupted: () => {
          this.held = [];
          if (this.turn === "play") void this.mouth.stop();
          this.turn = "new";
          this.saying = "";
          this.fresh = true;
        },
        turnDone: () => void this.turnDone(),
        closed: (problem) => this.lost(live, problem),
      },
    );
    this.live = live;
    this.connecting = live
      .connect()
      .then(() => {
        clearInterval(this.alive);
        // Silence counts as a sign of life; a ping does not.
        this.alive = setInterval(() => (this.active_ || !this.busy ? undefined : live.sound(Buffer.alloc(3200))), ALIVE_MS);
        this.alive.unref();
      })
      .catch((error: unknown) => {
        // An old conversation may be gone: begin a new one next time.
        this.resume = undefined;
        this.lost(live, error instanceof Error ? error.message : String(error));
      })
      .finally(() => (this.connecting = undefined));
    return live;
  }

  private lost(live: GeminiLive, problem: string | undefined): void {
    if (this.live !== live) return;
    this.resume = live.resumeWith ?? this.resume;
    this.live = undefined;
    clearInterval(this.alive);
    this.turn = "new";
    const was = this.active_;
    this.pause();
    if (problem) this.host.log(problem);
    if (was) this.host.failed(problem ?? "Gemini ended the connection.");
  }

  // ── the user ──────────────────────────────────────────────────────

  private heard(piece: string): void {
    if (this.host.waiting()) return;
    // The words of a sentence may still come in when the model has begun with it.
    if (this.fresh && Date.now() - this.lastPiece > APART_MS) {
      this.words = "";
      this.told = "";
      this.acted = false;
    }
    this.fresh = false;
    this.lastPiece = Date.now();
    this.words = `${this.words}${piece}`.replace(/\s+/g, " ").trimStart();
    clearTimeout(this.whole);
    this.whole = setTimeout(() => this.understood(), WHOLE_MS);
  }

  /** The user's words without Fry's name. */
  private get request(): string {
    const names = this.host.names.map((n) => n.replace(/[^\p{L}\p{N} ]/gu, "")).join("|");
    return this.words.replace(new RegExp(`^\\W*(?:(?:hey|ok|okay|hi|hello)\\W+)?(?:${names})\\b\\W*`, "iu"), "").trim();
  }

  private understood(): void {
    const text = this.request;
    if (!text || !this.active_) return;
    // What ends it is decided here, not by the model: it always works.
    const ends = dismissal(text, this.host.names, true);
    if (ends === "dismiss") return this.host.dismiss();
    if (ends === "stop") {
      this.silence();
      return this.host.stop();
    }
    this.tell(text);
  }

  /** The host hears each sentence once: what the model does for it may come before it is known to be complete. */
  private tell(text: string): void {
    if (text === this.told) return;
    this.told = text;
    this.host.heard(text);
  }

  // ── the model ─────────────────────────────────────────────────────

  private said(piece: string): void {
    this.saying += piece;
    if (this.turn === "play") this.host.state("speaking", this.saying.trim());
  }

  private sound(pcm: Buffer): void {
    this.fresh = true;
    if (this.turn === "new") this.beginTurn();
    if (this.turn === "drop") return;
    if (this.turn === "hold") this.held.push(pcm);
    else if (this.host.aloud) this.mouth.push({ pcm, rate: GEMINI_RATE });
  }

  private beginTurn(): void {
    const text = this.request;
    if (this.host.waiting() || (!this.active_ && !this.expected)) this.turn = "drop";
    else if (this.expected || this.host.always) this.play();
    else if (this.acted) this.turn = "drop";
    else if (asksSomething(text) && !isCommand(text)) this.play();
    else {
      // A command: when it is carried out, there is nothing to say.
      this.turn = "hold";
      if (!isCommand(text)) this.holding = setTimeout(() => this.turn === "hold" && !this.acted && !isCommand(this.request) && this.play(), HOLD_MS);
    }
  }

  private play(): void {
    clearTimeout(this.holding);
    this.turn = "play";
    this.host.taken();
    this.host.state("speaking", this.saying.trim() || undefined);
    const held = this.held.splice(0);
    if (!this.host.aloud) return;
    void this.mouth.begin();
    for (const pcm of held) this.mouth.push({ pcm, rate: GEMINI_RATE });
  }

  private async turnDone(): Promise<void> {
    clearTimeout(this.holding);
    // It answered, or asked something back, instead of doing it: that is worth hearing.
    if (this.turn === "hold" && !this.acted && this.held.length > 0) this.play();
    const played = this.turn === "play";
    const words = this.saying.trim();
    this.saying = "";
    this.held = [];
    this.turn = "new";
    this.fresh = true;
    if (played) {
      this.expected = false;
      await this.mouth.end();
    }
    // Something is still being done, or its result is about to be told.
    if (this.busy || this.expected) return;
    if (played && !this.host.aloud) return this.host.undelivered(words);
    if (this.active_ || played) this.host.done();
  }

  private async calls(live: GeminiLive, calls: GeminiCall[]): Promise<void> {
    // Fry is asking the user something: that comes first.
    if (this.host.waiting()) return calls.forEach((c) => live.result(c, "Not done: Fry is waiting for the user's answer to its own question. Say nothing.", "SILENT"));
    this.acted = true;
    this.fresh = true;
    this.host.taken();
    // "Sure, opening Spotify": it is being done, so that is not said.
    if (this.turn === "hold" || this.turn === "new") {
      this.held = [];
      clearTimeout(this.holding);
      this.turn = this.turn === "hold" ? "drop" : "new";
    }
    const said = this.request;
    if (said && this.active_ && !dismissal(said, this.host.names, true)) this.tell(said);
    await Promise.all(
      calls.map(async (call) => {
        this.running.add(call.id);
        let done: Handled;
        try {
          done = await this.host.call(call.name, call.args, said);
        } catch (error) {
          done = { result: `That did not work: ${error instanceof Error ? error.message : String(error)}`, speak: true };
        }
        // Cancelled, or sent away meanwhile.
        if (!this.running.delete(call.id)) return;
        const speak = done.speak || this.host.always;
        if (speak && !live.open) return this.host.undelivered(done.result);
        if (speak) this.expected = true;
        live.result(call, done.result, speak ? "WHEN_IDLE" : "SILENT");
        if (!speak && !this.busy) this.host.done(done.show);
      }),
    );
  }

  /** Nothing it was asked to do counts any more. */
  forget(): void {
    this.running.clear();
    this.expected = false;
  }
}
