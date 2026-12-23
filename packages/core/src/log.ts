import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { LoggedEvent, LoggedEventData } from "./events.js";
import { newId } from "./ids.js";

export interface SessionRow {
  id: string;
  createdAt: number;
  updatedAt: number;
  cwd: string;
  title: string | null;
  parentId: string | null;
  model: string;
  eventCount: number;
}

/** A match from searching every session (Phase 5 §3). */
export interface SearchHit {
  sessionId: string;
  seq: number;
  ts: number;
  role: "user" | "assistant" | "tool" | "shell";
  /** The matching text around the hit, with matches in [brackets]. */
  snippet: string;
  title: string | null;
  cwd: string;
  parentId: string | null;
  model: string;
}

const SCHEMA_VERSION = 3;
/** How long to wait for another Fry process that writes. */
const BUSY_MS = 5000;
const SQLITE_BUSY = 5;

/** A lease with no heartbeat for this long is free to take. */
export const LEASE_STALE_MS = 30_000;
const LEASE_HEARTBEAT_MS = 10_000;

/** Who holds a session open for writing. */
export interface LeaseHolder {
  holder: string;
  pid: number;
  host: string;
  heartbeatAt: number;
}

/** A session is open for writing in another Fry process (Phase 7 §4). */
export class SessionBusyError extends Error {
  constructor(
    readonly sessionId: string,
    readonly holder: LeaseHolder,
  ) {
    super(`Session ${sessionId} is open in another Fry (pid ${holder.pid}${holder.host === hostname() ? "" : ` on ${holder.host}`}). Close it there first.`);
    this.name = "SessionBusyError";
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
const INDEXED_TOOL_CHARS = 2_000;

/** The text of an event that the search index keeps, or undefined for events it skips. */
function searchEntry(data: LoggedEventData): { role: SearchHit["role"]; text: string } | undefined {
  switch (data.type) {
    case "user.message":
      return { role: "user", text: data.text };
    case "assistant.message": {
      const text = data.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("").trim();
      return text ? { role: "assistant", text } : undefined;
    }
    case "tool.result":
      return data.content ? { role: "tool", text: `${data.name}: ${data.content.slice(0, INDEXED_TOOL_CHARS)}` } : undefined;
    case "user.shell":
      return { role: "shell", text: `$ ${data.command}\n${data.output.slice(0, INDEXED_TOOL_CHARS)}` };
    default:
      return undefined;
  }
}

/** Words of a query as an FTS5 expression: each word quoted, so FTS syntax in the text cannot break it. */
export function ftsQuery(query: string, join: "AND" | "OR" = "AND"): string | undefined {
  const words = query.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 12) ?? [];
  if (words.length === 0) return undefined;
  return words.map((w) => `"${w.replace(/"/g, "")}"`).join(` ${join} `);
}

/**
 * Append-only session store on SQLite. One row per event, ordered by a per-session
 * sequence number; sessions carry only the metadata needed for listings.
 */
export class EventLog {
  readonly path: string;
  private db: DatabaseSync;
  private insertEvent: StatementSync;
  private touchSession: StatementSync;
  private insertSearch: StatementSync;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    // Several Fry processes share the log (the TUI, fry serve, the gateway): wait for a writer
    // instead of failing at once, from the first statement on.
    this.db = new DatabaseSync(path, { timeout: BUSY_MS });
    this.useWal();
    this.db.exec("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.migrate();
    this.insertEvent = this.db.prepare(
      "INSERT INTO events (session_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)",
    );
    this.touchSession = this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?");
    this.insertSearch = this.db.prepare("INSERT INTO search (session_id, seq, role, text) VALUES (?, ?, ?, ?)");
  }

  /**
   * Switch a new log to WAL. When several processes open it at once, SQLite refuses all but one of
   * them without waiting, whatever the timeout says: each would wait for the others' read lock.
   */
  private useWal(): void {
    const end = Date.now() + BUSY_MS;
    for (;;) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL;");
        return;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== SQLITE_BUSY || Date.now() > end) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 20);
      }
    }
  }

  private version(): number {
    return (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  }

  /** Bring the tables up to date: by one process, while others that open the log wait. */
  private migrate(): void {
    if (this.version() >= SCHEMA_VERSION) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have done it meanwhile.
      const from = this.version();
      if (from < 1) this.createTables();
      if (from < 2) this.createSearch();
      if (from < 3) this.createLeases();
      if (from < SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cwd        TEXT NOT NULL,
        title      TEXT,
        parent_id  TEXT REFERENCES sessions(id),
        model      TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        seq        INTEGER NOT NULL,
        ts         INTEGER NOT NULL,
        type       TEXT NOT NULL,
        data       TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sessions_updated ON sessions(updated_at DESC);
    `);
  }

  private createLeases(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_leases (
        session_id   TEXT PRIMARY KEY,
        holder       TEXT NOT NULL,
        pid          INTEGER NOT NULL,
        host         TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  /** The full-text index, filled from any events already logged (once, on upgrade). */
  private createSearch(): void {
    this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(session_id UNINDEXED, seq UNINDEXED, role UNINDEXED, text, tokenize = 'porter unicode61');`);
    const insert = this.db.prepare("INSERT INTO search (session_id, seq, role, text) VALUES (?, ?, ?, ?)");
    const rows = this.db.prepare("SELECT session_id, seq, data FROM events WHERE type IN ('user.message', 'assistant.message', 'tool.result', 'user.shell')").iterate() as Iterable<{
      session_id: string;
      seq: number;
      data: string;
    }>;
    for (const r of rows) {
      const entry = searchEntry(JSON.parse(r.data) as LoggedEventData);
      if (entry) insert.run(r.session_id, r.seq, entry.role, entry.text);
    }
  }

  createSession(opts: { cwd: string; model: string; parentId?: string; now?: number }): string {
    const now = opts.now ?? Date.now();
    const id = newId("ses", now);
    this.db
      .prepare("INSERT INTO sessions (id, created_at, updated_at, cwd, title, parent_id, model) VALUES (?, ?, ?, ?, NULL, ?, ?)")
      .run(id, now, now, opts.cwd, opts.parentId ?? null, opts.model);
    return id;
  }

  /** Append one event; returns it with its assigned sequence number. */
  append(sessionId: string, data: LoggedEventData, now: number = Date.now()): LoggedEvent {
    const seq = this.nextSeq(sessionId);
    this.insertEvent.run(sessionId, seq, now, data.type, JSON.stringify(data));
    const entry = searchEntry(data);
    if (entry) this.insertSearch.run(sessionId, seq, entry.role, entry.text);
    this.touchSession.run(now, sessionId);
    if (data.type === "model.changed") {
      this.db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(data.model, sessionId);
    }
    return { ...data, sessionId, seq, ts: now } as LoggedEvent;
  }

  private nextSeq(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?")
      .get(sessionId) as { seq: number };
    return row.seq + 1;
  }

  events(sessionId: string): LoggedEvent[] {
    const rows = this.db
      .prepare("SELECT seq, ts, data FROM events WHERE session_id = ? ORDER BY seq")
      .all(sessionId) as Array<{ seq: number; ts: number; data: string }>;
    return rows.map((r) => ({ ...(JSON.parse(r.data) as LoggedEventData), sessionId, seq: r.seq, ts: r.ts }) as LoggedEvent);
  }

  setTitle(sessionId: string, title: string): void {
    this.db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, sessionId);
  }

  getSession(id: string): SessionRow | undefined {
    const row = this.db.prepare(`${SESSION_SELECT} WHERE s.id = ?`).get(id) as RawSessionRow | undefined;
    return row ? toSessionRow(row) : undefined;
  }

  /** Find a session by full id or by a unique suffix, as shown in the UI. */
  findSession(idOrSuffix: string): SessionRow | undefined {
    const exact = this.getSession(idOrSuffix);
    if (exact) return exact;
    const suffix = idOrSuffix.includes("_") ? idOrSuffix.split("_").pop()! : idOrSuffix;
    const rows = this.db
      .prepare(`${SESSION_SELECT} WHERE s.id LIKE ? LIMIT 2`)
      .all(`%${suffix}`) as unknown as RawSessionRow[];
    return rows.length === 1 ? toSessionRow(rows[0]!) : undefined;
  }

  listSessions(opts: { cwd?: string; limit?: number } = {}): SessionRow[] {
    const limit = opts.limit ?? 20;
    const rows = (
      opts.cwd
        ? this.db.prepare(`${SESSION_SELECT} WHERE s.cwd = ? ORDER BY s.updated_at DESC LIMIT ?`).all(opts.cwd, limit)
        : this.db.prepare(`${SESSION_SELECT} ORDER BY s.updated_at DESC LIMIT ?`).all(limit)
    ) as unknown as RawSessionRow[];
    return rows.map(toSessionRow);
  }

  /**
   * Search every session, best match first (bm25, then newest). All words must match; when
   * nothing does, any word may.
   */
  search(query: string, opts: { limit?: number; exclude?: readonly string[]; topLevelOnly?: boolean } = {}): SearchHit[] {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 100);
    const exclude = new Set(opts.exclude ?? []);
    const run = (expr: string) =>
      this.db
        .prepare(
          `SELECT f.session_id, f.seq, f.role, snippet(search, 3, '[', ']', '…', 24) AS snippet, s.title, s.cwd, s.parent_id, s.model, e.ts
           FROM search f JOIN sessions s ON s.id = f.session_id JOIN events e ON e.session_id = f.session_id AND e.seq = f.seq
           WHERE search MATCH ? ORDER BY bm25(search), e.ts DESC LIMIT ?`,
        )
        .all(expr, limit * 3 + exclude.size) as Array<{ session_id: string; seq: number; role: SearchHit["role"]; snippet: string; title: string | null; cwd: string; parent_id: string | null; model: string; ts: number }>;
    const all = ftsQuery(query, "AND");
    if (!all) return [];
    let rows = run(all);
    const any = ftsQuery(query, "OR");
    if (rows.length === 0 && any && any !== all) rows = run(any);
    return rows
      .filter((r) => !exclude.has(r.session_id) && (!opts.topLevelOnly || (!r.parent_id && !r.model.startsWith("workflow:"))))
      .slice(0, limit)
      .map((r) => ({ sessionId: r.session_id, seq: r.seq, ts: r.ts, role: r.role, snippet: r.snippet, title: r.title, cwd: r.cwd, parentId: r.parent_id, model: r.model }));
  }

  /** Events after a sequence number, for followers and reconnecting clients. */
  eventsAfter(sessionId: string, seq: number): LoggedEvent[] {
    const rows = this.db.prepare("SELECT seq, ts, data FROM events WHERE session_id = ? AND seq > ? ORDER BY seq").all(sessionId, seq) as { seq: number; ts: number; data: string }[];
    return rows.map((r) => ({ ...(JSON.parse(r.data) as LoggedEventData), sessionId, seq: r.seq, ts: r.ts }) as LoggedEvent);
  }

  // ── leases: one writer per session (Phase 7 §4) ──

  private readonly held = new Map<string, string>();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  /** The live holder of a session's lease, if any. A stale or dead holder counts as none. */
  leaseHolder(sessionId: string, now = Date.now()): LeaseHolder | undefined {
    const row = this.db.prepare("SELECT holder, pid, host, heartbeat_at FROM session_leases WHERE session_id = ?").get(sessionId) as
      | { holder: string; pid: number; host: string; heartbeat_at: number }
      | undefined;
    if (!row) return undefined;
    if (now - row.heartbeat_at > LEASE_STALE_MS) return undefined;
    if (row.host === hostname() && row.pid !== process.pid && !pidAlive(row.pid)) return undefined;
    return { holder: row.holder, pid: row.pid, host: row.host, heartbeatAt: row.heartbeat_at };
  }

  /**
   * Take a session's lease for `holder`. Throws SessionBusyError when another process holds it.
   * Within one process the newer holder takes over: the code there decides which object writes.
   */
  acquireLease(sessionId: string, holder: string, now = Date.now()): void {
    const current = this.leaseHolder(sessionId, now);
    if (current && current.holder !== holder && current.pid !== process.pid) throw new SessionBusyError(sessionId, current);
    this.db
      .prepare("INSERT INTO session_leases (session_id, holder, pid, host, heartbeat_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET holder = excluded.holder, pid = excluded.pid, host = excluded.host, heartbeat_at = excluded.heartbeat_at")
      .run(sessionId, holder, process.pid, hostname(), now);
    this.held.set(sessionId, holder);
    if (!this.heartbeatTimer && this.path !== ":memory:") {
      this.heartbeatTimer = setInterval(() => this.heartbeat(), LEASE_HEARTBEAT_MS);
      this.heartbeatTimer.unref();
    }
  }

  /** Give a lease back, if `holder` still has it. */
  releaseLease(sessionId: string, holder: string): void {
    if (this.held.get(sessionId) === holder) this.held.delete(sessionId);
    try {
      this.db.prepare("DELETE FROM session_leases WHERE session_id = ? AND holder = ?").run(sessionId, holder);
    } catch {
      // The database may already be closed at exit.
    }
    if (this.held.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** Refresh every lease this log holds. Runs on a timer; exported for tests. */
  heartbeat(now = Date.now()): void {
    const stmt = this.db.prepare("UPDATE session_leases SET heartbeat_at = ? WHERE session_id = ? AND holder = ?");
    for (const [sessionId, holder] of this.held) {
      try {
        stmt.run(now, sessionId, holder);
      } catch {
        return;
      }
    }
  }

  close(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    const release = this.db.prepare("DELETE FROM session_leases WHERE session_id = ? AND holder = ?");
    for (const [sessionId, holder] of this.held) {
      try {
        release.run(sessionId, holder);
      } catch {
        break;
      }
    }
    this.held.clear();
    this.db.close();
  }
}

const SESSION_SELECT = `
  SELECT s.id, s.created_at, s.updated_at, s.cwd, s.title, s.parent_id, s.model,
         (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS event_count
  FROM sessions s`;

interface RawSessionRow {
  id: string;
  created_at: number;
  updated_at: number;
  cwd: string;
  title: string | null;
  parent_id: string | null;
  model: string;
  event_count: number;
}

function toSessionRow(r: RawSessionRow): SessionRow {
  return {
    id: r.id,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    cwd: r.cwd,
    title: r.title,
    parentId: r.parent_id,
    model: r.model,
    eventCount: r.event_count,
  };
}
