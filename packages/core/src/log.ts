import { mkdirSync } from "node:fs";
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

const SCHEMA_VERSION = 1;

/**
 * Append-only session store on SQLite. One row per event, ordered by a per-session
 * sequence number; sessions carry only the metadata needed for listings.
 */
export class EventLog {
  readonly path: string;
  private db: DatabaseSync;
  private insertEvent: StatementSync;
  private touchSession: StatementSync;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.migrate();
    this.insertEvent = this.db.prepare(
      "INSERT INTO events (session_id, seq, ts, type, data) VALUES (?, ?, ?, ?, ?)",
    );
    this.touchSession = this.db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?");
  }

  private migrate(): void {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (row.user_version >= SCHEMA_VERSION) return;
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
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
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

  close(): void {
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
