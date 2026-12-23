import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { Routines, type Speaker } from "@fry/live";
import { afterEach } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { type FakeApp, FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { Assistant, type AssistantConfig, type AssistantState } from "../src/assistant/assistant.js";
import type { SystemControl } from "../src/assistant/system.js";

const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0))
    // On Windows a folder stays for a moment after a program that ran in it was stopped.
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
export const folder = () => {
  const d = mkdtempSync(join(tmpdir(), "fry-hey-"));
  dirs.push(d);
  return d;
};
export const wait = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out: ${what}`);
};

/** A tenth of a second of silence as a WAV. */
const WAV = (() => {
  const b = Buffer.alloc(44 + 3200);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + 3200, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16_000, 24);
  b.writeUInt32LE(32_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(3200, 40);
  return b.toString("base64");
})();

/** An assistant whose microphone, voice and model are played by the test. */
export function setup(opts: { helper?: FakeHelper; speaker?: Partial<Speaker>; installed?: string[]; gemini?: { key: string; host: string }; config?: AssistantConfig; apps?: FakeApp[]; standby?: boolean; places?: { atWork: boolean; title: string } } = {}) {
  const dir = folder();
  const helper = opts.helper ?? new FakeHelper(opts.apps ?? [mailApp()]);
  helper.overlay = true;
  const said: string[] = [];
  const did: string[] = [];
  const states: AssistantState[] = [];
  const notes: string[] = [];
  let words = "";
  const speaker: Speaker = { say: async (t) => void said.push(t), cancel: () => {}, ...opts.speaker };
  const system: SystemControl = {
    volume: async (c) => (did.push(`volume ${JSON.stringify(c)}`), 40),
    media: async (k) => void did.push(`media ${k}`),
    battery: async () => ({ percent: 20, charging: false }),
    power: async (a) => void did.push(`power ${a}`),
    openUrl: async (u) => void did.push(`open ${u}`),
    openPlace: async (p) => void did.push(`place ${p}`),
  };
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const heard: string[] = [];
  const abouts: string[] = [];
  const resumed: string[] = [];
  const sent: string[] = [];
  let open: Session | undefined;
  let letGoOf: ((s: Session) => Promise<void>) | undefined;
  const routines = new Routines(join(dir, "routines"), join(dir, "live/ok.json"));
  const assistant = new Assistant({
    config: { followUpSeconds: 0.2, ...opts.config },
    dataDir: dir,
    learnedFile: join(dir, "learned.json"),
    routines,
    apps: () => opts.installed ?? [],
    ...(opts.gemini ? { gemini: opts.gemini } : {}),
    timersFile: join(dir, "timers.json"),
    cwd: dir,
    helper,
    transcriber: { name: "test", transcribe: async () => (heard.push(words), words) },
    speaker,
    system,
    standby: opts.standby ?? true,
    ...(opts.places
      ? {
          places: {
            phone: (id: string) => void sent.push(id),
            here: async () => ({ id: "ses_other", cwd: dir, ...opts.places! }),
            watch: (_open: () => readonly Session[], letGo: (s: Session) => Promise<void>) => ((letGoOf = letGo), () => {}),
          },
        }
      : {}),
    openSession: async (about, resume) => {
      abouts.push(about ?? "");
      if (resume) resumed.push(resume.id);
      const session = Session.create({ log, provider, model: TEST_MODEL, cwd: dir, version: "test", snapshot: () => ({ cwd: dir }), instructions: false, mode: "ask", questions: "normal" });
      open = session;
      return { session, dispose: async () => void (session.close(), open === session && (open = undefined)) };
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
      helper.emit({ event: "speech-end", ms: 1500, wav: WAV });
    });
  };
  /** What the light was told, in order. */
  const shown = () => helper.shellCalls.filter((c) => c.method === "Orb").map((c) => JSON.parse(c.args[0] as string) as { state: string; text?: string; esc?: boolean });
  return { resumed, sent, session: () => open, takeAway: () => letGoOf!(open!), abouts, dir, helper, said, did, states, notes, provider, log, assistant, routines, speech, heard, shown };
}
