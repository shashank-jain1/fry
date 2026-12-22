import { EchoGuard, Loudness } from "./echo.js";
import type { HelperApi, HelperEvent } from "./helper.js";

/** Sound as 16-bit mono samples. */
export interface Sound {
  pcm: Buffer;
  rate: number;
}

/** The driver's microphone stream is 16 kHz. */
const MIC_RATE = 16_000;
/** What of the user's words is kept from before Fry noticed them. */
const KEEP_MS = 700;
/** The room rings on for a moment after the last sound. */
const TAIL_MS = 180;

/**
 * What Fry says goes through here, so that it can be cut off: by a key, or by the user speaking
 * over it. While it speaks the driver cuts no utterances (they would be Fry's own words), and this
 * listens for somebody else. When there is somebody, Fry is silent at once and the driver goes on
 * with their sentence, from a little before it was noticed.
 */
export class Mouth {
  private readonly guard = new EchoGuard();
  private mic = new Loudness(MIC_RATE);
  private out: { rate: number; loudness: Loudness } | undefined;
  private speaking_ = false;
  private streaming = false;
  private kept: Buffer[] = [];
  private keptMs = 0;
  /** Sound handed to the driver that has not been played yet. */
  private queued = false;
  private emptied: (() => void) | undefined;
  private listener: ((pcm: Buffer) => void) | undefined;
  private readonly off: () => void;
  /** Whether the user can speak over it: not while Fry says again what it was cut off in by mistake. */
  yields = true;

  constructor(
    private readonly helper: HelperApi,
    /** The user began to speak over Fry, which has gone silent. */
    private readonly interrupted: () => void = () => {},
  ) {
    this.off = helper.onEvent((e) => this.event(e));
  }

  /** Whether this driver can do it. */
  static fits(helper: HelperApi): boolean {
    return helper.stream !== undefined && helper.play !== undefined;
  }

  get speaking(): boolean {
    return this.speaking_;
  }

  /** The microphone, without Fry's own voice in it: silence while it speaks. Undefined ends it. */
  async listen(listener: ((pcm: Buffer) => void) | undefined, backMs = 0): Promise<void> {
    this.listener = listener;
    await this.stream(listener !== undefined || this.speaking_, backMs);
  }

  private async stream(on: boolean, backMs = 0): Promise<void> {
    if (this.streaming === on) return;
    this.streaming = on;
    if (on) this.mic = new Loudness(MIC_RATE);
    await this.helper.stream!(on, backMs).catch(() => (this.streaming = false));
  }

  /** Fry begins to speak. `known`: the sound comes through `push`; otherwise a program of the system makes it. */
  async begin(known = true): Promise<void> {
    if (this.speaking_) return;
    this.speaking_ = true;
    this.kept = [];
    this.keptMs = 0;
    this.out = undefined;
    this.guard.begin(known);
    await this.helper.mute(true).catch(() => {});
    if (this.yields) await this.stream(true);
  }

  /** Play this after what is already playing. */
  push(sound: Sound): void {
    if (!this.speaking_ || sound.pcm.length === 0) return;
    if (this.out?.rate !== sound.rate) this.out = { rate: sound.rate, loudness: new Loudness(sound.rate) };
    this.guard.plays(this.out.loudness.of(sound.pcm));
    this.queued = true;
    // A second at a time: a long reply in one piece is a very long line to the driver.
    for (let at = 0; at < sound.pcm.length; at += sound.rate * 2) void this.helper.play!(sound.pcm.subarray(at, at + sound.rate * 2).toString("base64"), sound.rate).catch(() => this.dry());
  }

  /** Nothing more comes: wait until it has been said, or cut off. */
  async end(): Promise<void> {
    if (this.queued) await new Promise<void>((resolve) => (this.emptied = resolve));
    if (!this.speaking_) return;
    await new Promise((r) => setTimeout(r, TAIL_MS));
    await this.quiet(0);
  }

  /** Be silent now. */
  async stop(): Promise<void> {
    if (this.speaking_) await this.quiet(0);
  }

  close(): void {
    this.off();
    void this.stop();
    this.listener = undefined;
    void this.stream(false);
  }

  private async quiet(keepMs: number): Promise<void> {
    if (!this.speaking_) return;
    this.speaking_ = false;
    const playing = this.queued;
    this.dry();
    if (playing) void this.helper.hush?.().catch(() => {});
    await this.helper.mute(false, keepMs).catch(() => {});
    if (!this.speaking_) await this.stream(this.listener !== undefined);
  }

  private dry(): void {
    this.queued = false;
    this.emptied?.();
    this.emptied = undefined;
  }

  private event(e: HelperEvent): void {
    if (e.event === "played") return this.dry();
    if (e.event !== "sound") return;
    const pcm = Buffer.from(e.pcm, "base64");
    const moments = this.mic.of(pcm);
    if (!this.speaking_) {
      for (const m of moments) this.guard.room(m);
      this.listener?.(pcm);
      return;
    }
    this.kept.push(pcm);
    this.keptMs += (pcm.length / 2 / MIC_RATE) * 1000;
    while (this.kept.length > 1 && this.keptMs - (this.kept[0]!.length / 2 / MIC_RATE) * 1000 >= KEEP_MS) this.keptMs -= (this.kept.shift()!.length / 2 / MIC_RATE) * 1000;
    // Every moment is looked at, also after one that decides.
    const other = moments.map((m) => this.guard.hears(m)).some(Boolean);
    if (!other || !this.yields) return this.listener?.(Buffer.alloc(pcm.length));
    const theirs = Buffer.concat(this.kept);
    void this.quiet(KEEP_MS);
    this.interrupted();
    this.listener?.(theirs);
  }
}
