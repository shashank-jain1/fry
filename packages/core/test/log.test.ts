import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, newId, shortId } from "../src/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("EventLog", () => {
  it("appends events in order with per-session sequence numbers", () => {
    const log = new EventLog(":memory:");
    const a = log.createSession({ cwd: "/a", model: "test/m" });
    const b = log.createSession({ cwd: "/b", model: "test/m" });
    log.append(a, { type: "user.message", text: "one" });
    log.append(b, { type: "user.message", text: "other" });
    log.append(a, { type: "user.message", text: "two" });

    const events = log.events(a);
    expect(events.map((e) => [e.seq, e.type === "user.message" ? e.text : ""])).toEqual([
      [1, "one"],
      [2, "two"],
    ]);
    expect(log.events(b)).toHaveLength(1);
  });

  it("persists across reopen", () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-log-"));
    dirs.push(dir);
    const path = join(dir, "nested", "fry.db");
    const first = new EventLog(path);
    const id = first.createSession({ cwd: "/x", model: "test/m" });
    first.append(id, { type: "user.message", text: "hello" });
    first.setTitle(id, "hello");
    first.close();

    const second = new EventLog(path);
    expect(second.getSession(id)?.title).toBe("hello");
    expect(second.events(id)).toHaveLength(1);
    second.close();
  });

  it("finds sessions by the short id shown in the UI", () => {
    const log = new EventLog(":memory:");
    const id = log.createSession({ cwd: "/x", model: "test/m" });
    expect(log.findSession(shortId(id))?.id).toBe(id);
    expect(log.findSession(id.slice(-8))?.id).toBe(id);
    expect(log.findSession("nope")).toBeUndefined();
  });

  it("lists the most recently updated sessions first, optionally per directory", () => {
    const log = new EventLog(":memory:");
    const old = log.createSession({ cwd: "/x", model: "test/m", now: 1_000 });
    const recent = log.createSession({ cwd: "/x", model: "test/m", now: 2_000 });
    log.createSession({ cwd: "/y", model: "test/m", now: 3_000 });
    log.append(old, { type: "user.message", text: "bump" }, 4_000);

    expect(log.listSessions({ cwd: "/x" }).map((s) => s.id)).toEqual([old, recent]);
    expect(log.listSessions()).toHaveLength(3);
  });

  it("tracks the current model in session metadata", () => {
    const log = new EventLog(":memory:");
    const id = log.createSession({ cwd: "/x", model: "a/one" });
    log.append(id, { type: "model.changed", model: "b/two" });
    expect(log.getSession(id)?.model).toBe("b/two");
  });
});

describe("ids", () => {
  it("sort by creation time", () => {
    expect(newId("ses", 1_000) < newId("ses", 2_000)).toBe(true);
    expect(newId("ses")).toMatch(/^ses_[0-9a-z]{17}$/);
  });
});
