import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import type { EventLog, Session, SessionRow } from "@fry/core";
import { topLevel } from "./worker.js";

/**
 * Hand over between places (Phase 16 §2): the terminal, the browser, the phone and the voice are
 * separate programs, and one session is open in one of them. A place that wants a session leaves a
 * note; the one that has it stops at once, lets go and says whether it was at work; then the new place
 * opens the same session and goes on. The conversation itself is in the log all the time.
 */
export type Place = "terminal" | "browser" | "phone" | "voice";

interface Want {
  by: Place;
  at: number;
}
interface Gone {
  atWork: boolean;
  at: number;
}

/** A note nobody took for this long is about something else. */
const STALE_MS = 60_000;
const LET_GO_MS = 15_000;

export const PLACE_NAMES: Record<Place, string> = { terminal: "the terminal", browser: "the browser", phone: "your phone", voice: "Hey Fry" };

/** What the model hears when its work was cut by the move. */
export const goOnText = (to: Place): string => `Go on where you stopped. The user moved this conversation to ${to === "phone" ? "their phone" : to === "voice" ? "the voice assistant" : PLACE_NAMES[to]}, and that interrupted you.`;

const noteFile = (dataDir: string, name: string) => join(dataDir, "handover", `${name.replace(/[^\w-]/g, "")}.json`);

function put(dataDir: string, name: string, value: object): void {
  mkdirSync(join(dataDir, "handover"), { recursive: true, mode: 0o700 });
  const file = noteFile(dataDir, name);
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${file}.${process.pid}`, file);
}

function get<T extends { at: number }>(dataDir: string, name: string): T | undefined {
  try {
    const note = JSON.parse(readFileSync(noteFile(dataDir, name), "utf8")) as T;
    return Date.now() - note.at < STALE_MS ? note : undefined;
  } catch {
    return undefined;
  }
}

const remove = (dataDir: string, name: string) => rmSync(noteFile(dataDir, name), { force: true });

/** Ask the phone to come and get a session. The gateway, which speaks for the phone, looks for this. */
export const offerToPhone = (dataDir: string, id: string): void => put(dataDir, "phone", { id, at: Date.now() });

export function takeOffer(dataDir: string): string | undefined {
  const offer = get<{ id: string; at: number }>(dataDir, "phone");
  if (offer) remove(dataDir, "phone");
  return offer?.id;
}

type Leases = Pick<EventLog, "leaseHolder">;
const heldElsewhere = (log: Leases, id: string) => {
  const holder = log.leaseHolder(id);
  return holder !== undefined && holder.pid !== process.pid;
};

/** Get a session from the place that has it. True when that place was at work on it. */
export async function takeOver(log: Leases, dataDir: string, id: string, by: Place, waitMs = LET_GO_MS): Promise<boolean> {
  if (!heldElsewhere(log, id)) return false;
  remove(dataDir, `gone-${id}`);
  put(dataDir, `want-${id}`, { by, at: Date.now() } satisfies Want);
  try {
    for (const end = Date.now() + waitMs; Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, 100));
      if (!heldElsewhere(log, id)) return get<Gone>(dataDir, `gone-${id}`)?.atWork === true;
    }
  } finally {
    remove(dataDir, `want-${id}`);
    remove(dataDir, `gone-${id}`);
  }
  throw new Error("Another window of Fry has that session open and did not let go of it. Close it there.");
}

/**
 * Look for places that want what is open here. `letGo` stops the work and closes the session; this
 * says before that whether there was work, as the other place looks as soon as the session is free.
 */
export function watchWanted(dataDir: string, open: () => readonly Session[], letGo: (session: Session, by: Place) => Promise<void>): () => void {
  let at = false;
  const timer = setInterval(() => {
    if (at) return;
    for (const session of open()) {
      const want = get<Want>(dataDir, `want-${session.id}`);
      if (!want) continue;
      at = true;
      remove(dataDir, `want-${session.id}`);
      put(dataDir, `gone-${session.id}`, { atWork: session.busy, at: Date.now() } satisfies Gone);
      void letGo(session, want.by)
        .catch(() => {})
        .finally(() => (at = false));
      return;
    }
  }, 400);
  timer.unref();
  return () => clearInterval(timer);
}

/** Stop what a session does and wait until it has. */
export async function settle(session: Session, waitMs = 10_000): Promise<void> {
  if (session.busy) session.abort();
  for (const end = Date.now() + waitMs; session.busy && Date.now() < end; ) await new Promise((r) => setTimeout(r, 25));
}

/** What "here" means without a name: the session open in another place, else the last one that is not open here. */
export function lastElsewhere(log: EventLog, dataDir: string, here?: string): SessionRow | undefined {
  // Not the copies in which Fry works by itself.
  const rows = topLevel(log, undefined, 40).filter((r) => r.id !== here && r.eventCount > 2 && !r.cwd.startsWith(join(dataDir, "worktrees") + sep));
  return rows.find((r) => heldElsewhere(log, r.id)) ?? rows[0];
}

export const NO_PHONE = "Your phone is not connected: that needs `fry gateway` running, and yourself approved there (`fry gateway setup`).";
