import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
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

  it("waits for another process that has a new log locked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-log-"));
    dirs.push(dir);
    const path = join(dir, "fry.db");
    const other = new Worker(
      `const { DatabaseSync } = require("node:sqlite");
       const db = new DatabaseSync(require("node:worker_threads").workerData);
       db.exec("BEGIN EXCLUSIVE; CREATE TABLE other (a)");
       require("node:worker_threads").parentPort.postMessage("locked");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`,
      { eval: true, workerData: path },
    );
    await new Promise((r) => other.once("message", r));
    const log = new EventLog(path);
    expect(log.listSessions()).toEqual([]);
    log.close();
    await other.terminate();
  });

  it("is opened by many at the same moment, new or from an earlier version", async () => {
    const built = new URL("../dist/log.js", import.meta.url).href;
    const dir = mkdtempSync(join(tmpdir(), "fry-log-"));
    dirs.push(dir);
    const open = async (path: string) => {
      const gate = new Int32Array(new SharedArrayBuffer(4));
      const workers = Array.from({ length: 6 }, () => new Worker(
        `const { parentPort, workerData } = require("node:worker_threads");
         import(workerData.built).then(({ EventLog }) => {
           parentPort.postMessage("ready");
           Atomics.wait(workerData.gate, 0, 0);
           try { new EventLog(workerData.path).close(); parentPort.postMessage("ok"); } catch (e) { parentPort.postMessage(String(e)); }
         });`,
        { eval: true, workerData: { built, path, gate } },
      ));
      const said = (w: Worker) => new Promise<unknown>((resolve, reject) => { w.once("message", resolve); w.once("error", reject); });
      await Promise.all(workers.map(said));
      const results = workers.map(said);
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      return Promise.all(results);
    };
    for (let i = 0; i < 5; i++) {
      const path = join(dir, `${i}.db`);
      expect(await open(path)).toEqual(Array(6).fill("ok"));
      // Back to version 1, with something to index: it is indexed once, whoever comes first.
      const log = new EventLog(path);
      const id = log.createSession({ cwd: "/x", model: "test/m" });
      log.append(id, { type: "user.message", text: "the cat is called Biscuit" });
      log.close();
      const db = new DatabaseSync(path);
      db.exec("DROP TABLE search; PRAGMA user_version = 1;");
      db.close();
      expect(await open(path)).toEqual(Array(6).fill("ok"));
      const after = new DatabaseSync(path);
      expect(after.prepare("SELECT count(*) AS n FROM search").get()).toEqual({ n: 1 });
      after.close();
    }
  }, 30_000);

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
