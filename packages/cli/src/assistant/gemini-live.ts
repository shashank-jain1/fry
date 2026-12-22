/**
 * Google's Gemini Live API over its WebSocket: sound goes in as it is spoken, and sound, words and
 * tool calls come out. No package is needed for it; the messages are the ones in Google's reference
 * (BidiGenerateContent, v1beta).
 */

const HOST = "wss://generativelanguage.googleapis.com";
const PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
/** Free without a limit on requests a day; the newer gemini-live-1 allows 20 a day for free. */
export const GEMINI_LIVE_MODEL = "gemini-4-live";
export const GEMINI_VOICES = ["Kore", "Puck", "Charon", "Aoede", "Fenrir", "Leda", "Orus", "Zephyr"] as const;
/** What comes back is at this rate. */
export const GEMINI_RATE = 24_000;
/** How long the connection may take before the request is understood on this computer instead. */
const CONNECT_MS = 5000;

export interface GeminiTool {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export interface GeminiCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** What the model does with a tool's result: nothing, or say something about it. */
export type Scheduling = "SILENT" | "WHEN_IDLE" | "INTERRUPT";

export interface GeminiEvents {
  /** 24 kHz, 16-bit, mono. */
  sound(pcm: Buffer): void;
  /** What the user said, in pieces. */
  heard(text: string): void;
  /** What the model says, in pieces. */
  said(text: string): void;
  call(calls: GeminiCall[]): void;
  /** Calls whose results nobody waits for any more. */
  cancelled(ids: string[]): void;
  /** The user spoke over the model: what it was saying ends. */
  interrupted(): void;
  /** The model has finished its turn. */
  turnDone(): void;
  /** The connection is gone; `problem` when it was not closed on purpose. */
  closed(problem?: string): void;
}

export interface GeminiOptions {
  key: string;
  model?: string;
  voice?: string;
  instructions: string;
  tools: readonly GeminiTool[];
  /** Words the user is likely to say, such as the names of their apps. */
  vocabulary?: readonly string[];
  /** ms of silence that end what the user says. */
  silenceMs?: number;
  /** Goes on with an earlier conversation. */
  resume?: string;
  /** For tests. */
  host?: string;
  connectMs?: number;
}

interface ServerMessage {
  setupComplete?: unknown;
  serverContent?: {
    modelTurn?: { parts?: { inlineData?: { data?: string } }[] };
    turnComplete?: boolean;
    interrupted?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
  };
  toolCall?: { functionCalls?: { id?: string; name?: string; args?: Record<string, unknown> }[] };
  toolCallCancellation?: { ids?: string[] };
  goAway?: { timeLeft?: string };
  sessionResumptionUpdate?: { newHandle?: string; resumable?: boolean };
}

/** The first message: how this conversation is to be. */
export function setupMessage(opts: Omit<GeminiOptions, "key">): Record<string, unknown> {
  return {
    setup: {
      model: `models/${opts.model ?? GEMINI_LIVE_MODEL}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice ?? GEMINI_VOICES[0] } } },
      },
      systemInstruction: { parts: [{ text: opts.instructions }] },
      tools: [{ functionDeclarations: opts.tools.map((t) => ({ name: t.name, description: t.description, ...(t.parameters ? { parameters: t.parameters } : {}), behavior: "NON_BLOCKING" })) }],
      realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: opts.silenceMs ?? 600, prefixPaddingMs: 200 }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS" },
      inputAudioTranscription: opts.vocabulary?.length ? { customVocabulary: opts.vocabulary } : {},
      outputAudioTranscription: {},
      // A conversation goes on for longer than the model holds, and past a lost connection.
      contextWindowCompression: { triggerTokens: "24000", slidingWindow: { targetTokens: "8000" } },
      sessionResumption: opts.resume ? { handle: opts.resume } : {},
    },
  };
}

export class GeminiLive {
  private socket: WebSocket | undefined;
  private ready = false;
  private ended = false;
  /** Sound from before the connection was there. */
  private early: string[] = [];
  private handle: string | undefined;
  private leaving = false;

  constructor(
    private readonly opts: GeminiOptions,
    private readonly on: GeminiEvents,
  ) {}

  /** Resolves when it listens. Rejects with what to tell the user; the key is in none of it. */
  connect(): Promise<void> {
    const url = `${this.opts.host ?? HOST}${PATH}?key=${encodeURIComponent(this.opts.key)}`;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.binaryType = "arraybuffer";
      const timer = setTimeout(() => finish("Gemini did not answer in time."), this.opts.connectMs ?? CONNECT_MS);
      const finish = (problem?: string) => {
        clearTimeout(timer);
        if (this.ended) return;
        if (this.ready) {
          this.ended = true;
          this.on.closed(problem);
          return;
        }
        this.ended = true;
        socket.close();
        reject(new Error(problem ?? "Gemini closed the connection."));
      };
      socket.onopen = () => socket.send(JSON.stringify(setupMessage(this.opts)));
      socket.onerror = () => finish("Gemini could not be reached. Is this computer online?");
      socket.onclose = (e) => finish(e.code === 1000 ? undefined : closeReason(e.code, e.reason, this.opts.model ?? GEMINI_LIVE_MODEL));
      socket.onmessage = (e: MessageEvent) => {
        let m: ServerMessage;
        try {
          m = JSON.parse(typeof e.data === "string" ? e.data : Buffer.from(e.data as ArrayBuffer).toString("utf8")) as ServerMessage;
        } catch {
          return;
        }
        if (m.setupComplete !== undefined && !this.ready) {
          clearTimeout(timer);
          this.ready = true;
          for (const pcm of this.early.splice(0)) this.sendSound(pcm);
          resolve();
        }
        this.message(m);
      };
    });
  }

  get open(): boolean {
    return this.ready && !this.ended;
  }

  /** What to give as `resume` to go on with this conversation in a new connection. */
  get resumeWith(): string | undefined {
    return this.handle;
  }

  /** The server is about to close this connection: use another one for the next request. */
  get old(): boolean {
    return this.leaving;
  }

  /** 16 kHz, 16-bit, mono. Kept until the connection is there. */
  sound(pcm: Buffer): void {
    const data = pcm.toString("base64");
    if (this.ready) this.sendSound(data);
    else if (!this.ended) this.early.push(data);
  }

  private sendSound(data: string): void {
    this.send({ realtimeInput: { audio: { data, mimeType: "audio/pcm;rate=16000" } } });
  }

  /** The microphone is off for now. */
  soundEnds(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  text(text: string): void {
    this.send({ realtimeInput: { text } });
  }

  result(call: Pick<GeminiCall, "id" | "name">, result: string, scheduling: Scheduling): void {
    this.send({ toolResponse: { functionResponses: [{ id: call.id, name: call.name, response: { result }, scheduling }] } });
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.socket?.close(1000);
  }

  private send(message: Record<string, unknown>): void {
    if (this.open && this.socket!.readyState === WebSocket.OPEN) this.socket!.send(JSON.stringify(message));
  }

  private message(m: ServerMessage): void {
    if (this.ended) return;
    const c = m.serverContent;
    if (c) {
      if (c.inputTranscription?.text) this.on.heard(c.inputTranscription.text);
      if (c.interrupted) this.on.interrupted();
      if (c.outputTranscription?.text) this.on.said(c.outputTranscription.text);
      for (const p of c.modelTurn?.parts ?? []) if (p.inlineData?.data) this.on.sound(Buffer.from(p.inlineData.data, "base64"));
      if (c.turnComplete) this.on.turnDone();
    }
    const calls = (m.toolCall?.functionCalls ?? []).flatMap((f) => (f.name ? [{ id: f.id ?? "", name: f.name, args: f.args ?? {} }] : []));
    if (calls.length > 0) this.on.call(calls);
    if (m.toolCallCancellation?.ids?.length) this.on.cancelled(m.toolCallCancellation.ids);
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle;
    if (m.goAway) this.leaving = true;
  }
}

/** Why it ended, in words that say what to do. */
export function closeReason(code: number, reason: string, model: string): string {
  if (/api key|API_KEY|unauthenticated|permission/i.test(reason)) return "Google did not accept the Gemini key. `fry auth set gemini` takes a new one, from aistudio.google.com/apikey.";
  if (/quota|rate|exhausted|exceeded/i.test(reason)) return "The free limit of Gemini Live is used up for the moment.";
  if (/not found|not supported|unsupported model/i.test(reason)) return `Google has no Live model called ${model} for this key.`;
  // Google's own words, without anything that could be the address with the key in it.
  const words = reason.replace(/\S*key=\S*/gi, "").trim().slice(0, 160);
  return `Gemini ended the connection (${code}${words ? `: ${words}` : ""}).`;
}
