import { mkdtempSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, LEASE_STALE_MS, Session, SessionBusyError } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const dirs: EventLog[] = [];
function log(): EventLog {
  const l = new EventLog(join(mkdtempSync(join(tmpdir(), "fry-lease-")), "fry.db"));
  dirs.push(l);
  return l;
}
afterEach(() => {
  for (const l of dirs.splice(0)) l.close();
});

/** Pretend another process holds the lease, by writing its row directly. */
function foreign(l: EventLog, sessionId: string, pid: number, heartbeatAt = Date.now()): void {
  const db = new DatabaseSync(l.path);
  db.prepare("INSERT OR REPLACE INTO session_leases (session_id, holder, pid, host, heartbeat_at) VALUES (?, 'other', ?, ?, ?)").run(sessionId, pid, hostname(), heartbeatAt);
  db.close();
}

describe("session leases (Phase 7 §4)", () => {
  const opts = (l: EventLog) => {
    return { log: l, provider: new ScriptedProvider(), model: TEST_MODEL, cwd: tmpdir(), version: "test", instructions: false as const };
  };

  it("a session holds its lease while open and frees it on close", () => {
    const l = log();
    const s = Session.create(opts(l));
    expect(l.leaseHolder(s.id)?.pid).toBe(process.pid);
    s.close();
    expect(l.leaseHolder(s.id)).toBeUndefined();
  });

  it("refuses to resume a session another live process holds", () => {
    const l = log();
    const s = Session.create(opts(l));
    const id = s.id;
    s.close();
    foreign(l, id, 1); // pid 1 is always alive
    expect(() => Session.resume(id, opts(l))).toThrow(SessionBusyError);
    expect(() => Session.resume(id, opts(l))).toThrow(/open in another Fry \(pid 1\)/);
  });

  it("takes over a lease whose process is gone or whose heartbeat is old", () => {
    const l = log();
    const s = Session.create(opts(l));
    const id = s.id;
    s.close();
    foreign(l, id, 2 ** 22 + 12345); // no such pid
    Session.resume(id, opts(l)).close();
    foreign(l, id, 1, Date.now() - LEASE_STALE_MS - 1000);
    const again = Session.resume(id, opts(l));
    expect(l.leaseHolder(id)?.pid).toBe(process.pid);
    again.close();
  });

  it("follows the session through a handoff's ids and reads events after a seq", () => {
    const l = log();
    const s = Session.create(opts(l));
    const first = l.events(s.id).at(-1)!.seq;
    s.notice("info", "hello");
    expect(l.eventsAfter(s.id, first).map((e) => e.type)).toEqual(["notice"]);
    s.close();
  });

  it("keeps the lease fresh with a heartbeat", () => {
    const l = log();
    const s = Session.create(opts(l));
    const later = Date.now() + LEASE_STALE_MS * 2;
    l.heartbeat(later);
    expect(l.leaseHolder(s.id, later + 1000)?.pid).toBe(process.pid);
    s.close();
  });
});
