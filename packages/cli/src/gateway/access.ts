/**
 * Who may talk to Fry through the gateway (Phase 5 §5.4). Default deny: a stranger gets a
 * one-time pairing code, and nothing happens until the owner approves it from the CLI or the
 * TUI. The file is re-read on every check, so an approval needs no restart.
 */
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface AllowedUser {
  platform: string;
  userId: string;
  name: string;
  approvedAt: number;
  owner?: boolean;
}

export interface PendingCode {
  code: string;
  platform: string;
  userId: string;
  chatId: string;
  name: string;
  created: number;
  expires: number;
  /** When the stranger was last sent the code, to reply at most once per REPLY_GAP_MS. */
  lastReply: number;
}

interface AccessFile {
  allowed: AllowedUser[];
  pending: PendingCode[];
}

/** No 0/O, 1/I/L: codes are read off a phone and typed. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const CODE_TTL_MS = 60 * 60 * 1000;
export const REPLY_GAP_MS = 10 * 60 * 1000;
const MAX_PENDING = 5;

export class AccessStore {
  readonly path: string;

  constructor(
    dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(dataDir, "gateway", "access.json");
  }

  allowed(): AllowedUser[] {
    return this.read().allowed;
  }

  pending(): PendingCode[] {
    const now = this.now();
    return this.read().pending.filter((p) => p.expires > now);
  }

  isAllowed(platform: string, userId: string): boolean {
    return this.read().allowed.some((u) => u.platform === platform && u.userId === userId);
  }

  isOwner(platform: string, userId: string): boolean {
    return this.read().allowed.some((u) => u.platform === platform && u.userId === userId && u.owner === true);
  }

  /** The owner's private chat on a platform (the user id is the chat id there), for job delivery. */
  ownerChat(platform?: string): { platform: string; chatId: string } | undefined {
    const owner = this.read().allowed.find((u) => u.owner && (!platform || u.platform === platform));
    return owner ? { platform: owner.platform, chatId: owner.userId } : undefined;
  }

  /**
   * A stranger wrote: their code (the same one while it is valid) and whether to send it now.
   */
  requestCode(platform: string, userId: string, chatId: string, name: string): { code: string; reply: boolean } {
    const now = this.now();
    const file = this.read();
    file.pending = file.pending.filter((p) => p.expires > now);
    const existing = file.pending.find((p) => p.platform === platform && p.userId === userId);
    if (existing) {
      const reply = now - existing.lastReply >= REPLY_GAP_MS;
      if (reply) existing.lastReply = now;
      this.write(file);
      return { code: existing.code, reply };
    }
    const code = newCode();
    file.pending.push({ code, platform, userId, chatId, name, created: now, expires: now + CODE_TTL_MS, lastReply: now });
    const same = file.pending.filter((p) => p.platform === platform);
    if (same.length > MAX_PENDING) {
      const oldest = same.sort((a, b) => a.created - b.created)[0]!;
      file.pending = file.pending.filter((p) => p !== oldest);
    }
    this.write(file);
    return { code, reply: true };
  }

  /** Approve a code, typed with or without the dash, in any case. While there is no owner, the person approved becomes the owner. */
  approve(typed: string): AllowedUser {
    const code = normaliseCode(typed);
    const now = this.now();
    const file = this.read();
    const hit = file.pending.find((p) => normaliseCode(p.code) === code);
    if (!hit) throw new Error(`No pending code ${typed}. \`fry gateway pending\` lists them; codes last an hour.`);
    if (hit.expires <= now) throw new Error(`Code ${hit.code} has expired. Ask them to message the bot again for a new one.`);
    file.pending = file.pending.filter((p) => p !== hit);
    const user: AllowedUser = { platform: hit.platform, userId: hit.userId, name: hit.name, approvedAt: now, ...(!file.allowed.some((u) => u.owner) ? { owner: true } : {}) };
    file.allowed = [...file.allowed.filter((u) => !(u.platform === hit.platform && u.userId === hit.userId)), user];
    this.write(file);
    return user;
  }

  /** Remove someone, by user id or name. */
  revoke(ref: string): AllowedUser {
    const file = this.read();
    const matches = file.allowed.filter((u) => u.userId === ref || u.name.toLowerCase() === ref.toLowerCase());
    if (matches.length === 0) throw new Error(`Nobody called ${ref} is approved.`);
    if (matches.length > 1) throw new Error(`${matches.length} people match ${ref}; use their user id.`);
    file.allowed = file.allowed.filter((u) => u !== matches[0]);
    // Nobody is promoted: the next person approved from this computer becomes the owner.
    this.write(file);
    return matches[0]!;
  }

  private read(): AccessFile {
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<AccessFile>;
      return { allowed: Array.isArray(parsed.allowed) ? parsed.allowed : [], pending: Array.isArray(parsed.pending) ? parsed.pending : [] };
    } catch {
      return { allowed: [], pending: [] };
    }
  }

  private write(file: AccessFile): void {
    mkdirSync(join(this.path, ".."), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

function newCode(): string {
  let raw = "";
  for (let i = 0; i < 8; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
