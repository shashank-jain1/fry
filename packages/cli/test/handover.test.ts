import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventLog, Session } from "@fry/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScriptedProvider, TEST_MODEL } from "../../core/test/helpers.js";
import { lastElsewhere, offerToPhone, takeOffer, takeOver } from "../src/handover.js";
import { sendToPhone } from "../src/gateway/command.js";
import { quickCommands } from "../src/assistant/quick.js";
import { setup as hey } from "./hey-harness.js";

// Hand over between places (Phase 16 §2): one session, open in one place at a time.

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), "fry-hand-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
};
const dist = (p: string) => new URL(`../../${p}`, import.meta.url).href;

describe("hand over", () => {
  it("gets a session from another process at work, which stops, and opens it here", async () => {
    const dir = folder();
    const script = join(dir, "other.mjs");
    writeFileSync(
      script,
      `import { EventLog, Session } from ${JSON.stringify(dist("core/dist/index.js"))};
       import { settle, watchWanted } from ${JSON.stringify(dist("cli/dist/handover.js"))};
       const log = new EventLog(${JSON.stringify(join(dir, "fry.db"))});
       const model = { provider: "test", id: "slow", name: "Slow", contextWindow: 1e5, maxOutput: 8e3, reasoning: false };
       const provider = { listModels: () => [model], resolveModel: () => model, isConfigured: async () => true, async *stream(r) { await new Promise((d) => r.signal?.addEventListener("abort", d)); yield { type: "done", result: { parts: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, stopReason: "aborted" } }; } };
       const session = Session.create({ log, provider, model, cwd: ${JSON.stringify(dir)}, version: "t", instructions: false });
       watchWanted(${JSON.stringify(dir)}, () => [session], async (s, by) => { await settle(s); s.close(); console.log("gone to " + by); });
       void session.prompt("long work");
       setInterval(() => {}, 1000);
       setTimeout(() => console.log(session.id), 100);`,
    );
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => child.kill());
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    await vi.waitFor(() => expect(out).toMatch(/ses_\w+\n/), 8000);
    const id = /ses_\w+/.exec(out)![0];

    const log = new EventLog(join(dir, "fry.db"));
    cleanups.push(() => log.close());
    const options = { log, provider: new ScriptedProvider(), model: TEST_MODEL, cwd: dir, version: "t" };
    expect(() => Session.resume(id, options)).toThrow();
    expect(await takeOver(log, dir, id, "voice")).toBe(true);
    const session = Session.resume(id, options);
    expect(session.events().some((e) => e.type === "user.message" && e.text === "long work")).toBe(true);
    await vi.waitFor(() => expect(out).toContain("gone to voice"));
    session.close();
    // Nobody has it now: nothing to wait for.
    expect(await takeOver(log, dir, id, "terminal")).toBe(false);
  }, 20_000);

  it("says so when the other place does not let go", async () => {
    const dir = folder();
    await expect(takeOver({ leaseHolder: () => ({ holder: "x", pid: 1, host: "h", heartbeatAt: 0 }) }, dir, "ses_1", "terminal", 300)).rejects.toThrow("did not let go");
  });

  it("offers to the phone once, and only when there is one", () => {
    const dir = folder();
    expect(sendToPhone(dir, "ses_1")).toContain("fry gateway");
    expect(takeOffer(dir)).toBeUndefined();
    offerToPhone(dir, "ses_1");
    expect([takeOffer(dir), takeOffer(dir)]).toEqual(["ses_1", undefined]);
  });

  it("knows which session is meant, and not the copies Fry works in by itself", async () => {
    const dir = folder();
    const log = new EventLog(":memory:");
    const make = async (cwd: string) => {
      const s = Session.create({ log, provider: new ScriptedProvider().queue({ text: "ok" }), model: TEST_MODEL, cwd, version: "t" });
      await s.prompt("hi");
      s.close();
      return s.id;
    };
    const mine = await make(dir);
    await make(join(dir, "worktrees", "repo", "night-1"));
    expect(lastElsewhere(log, dir)?.id).toBe(mine);
    expect(lastElsewhere(log, dir, mine)).toBeUndefined();
  });

  it("understands it when it is said", () => {
    for (const s of ["send this to my phone", "Move this conversation over to my phone.", "continue on my phone"]) expect(quickCommands(s), s).toEqual([{ do: "move", to: "phone" }]);
    for (const s of ["continue what I was doing", "pick up where I left off", "go on with my last session"]) expect(quickCommands(s), s).toEqual([{ do: "move", to: "here" }]);
    expect(quickCommands("send this photo to my phone")).toBeUndefined();
  });

  it("goes on by voice with what is open elsewhere, and lets go of it again", async () => {
    const h = hey({ places: { atWork: true, title: "the login" } });
    await h.assistant.start();
    h.provider.queue({ text: "The login works again." });
    await h.speech("hey fry continue what I was doing");
    await vi.waitFor(() => expect(h.provider.requests.length).toBeGreaterThan(0));
    expect(JSON.stringify(h.provider.requests[0]!.messages)).toContain("Go on where you stopped");
    expect(h.said.join(" ")).toContain("I have it: the login.");
    expect(h.resumed).toHaveLength(1);
    const session = h.session()!;
    await h.takeAway();
    expect(h.session()).toBeUndefined();
    expect(session.busy).toBe(false);
    // The next request gets a session of its own.
    h.provider.queue({ text: "Four." });
    await h.speech("hey fry send this to my phone");
    await vi.waitFor(() => expect(h.said.join(" ")).toContain("nothing to send yet"));
    expect(h.sent).toEqual([]);
  });
});
