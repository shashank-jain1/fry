// Fry Live started the way /live starts it, on a real Mac. In its own file, and run on its own: one
// session has live control at a time, so there must be one driver. FRY_MAC_DESKTOP_TESTS=1 runs it.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHelper } from "../src/helper.js";
import { type LiveSession, startLive } from "../src/live.js";

const skip = process.platform !== "darwin" || process.env.FRY_MAC_DESKTOP_TESTS !== "1";

describe.skipIf(skip)("Fry Live's start on macOS", () => {
  let form: ChildProcess;
  let live: LiveSession | undefined;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-form-"));
    execFileSync("swiftc", ["-o", join(dir, "form"), join(import.meta.dirname, "fixtures/macos/form.swift")], { stdio: "inherit" });
    form = spawn(join(dir, "form"), [], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => form.stdout!.on("data", (b: Buffer) => b.toString().includes("ready") && r()));
  }, 240_000);

  afterAll(async () => {
    await live?.close();
    form?.kill();
  });

  it("starts, sees the allowed app and takes pictures", async () => {
    live = await startLive({ dataDir: mkdtempSync(join(tmpdir(), "fry-live-")), apps: ["form"], imagesAllowed: () => true });
    expect(live).toMatchObject({ overlay: true, takeover: true });
    expect(live.prompt).toContain("This is a Mac");
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      const look = await live.controller.look("form", { pixels: true });
      console.log(`look with a picture ${i + 1}: ${Math.round(performance.now() - t)} ms`);
      expect(look.image?.width).toBeGreaterThan(300);
    }
    await expect(live.controller.look("Finder")).rejects.toThrow(/not allowed/);
  });

  it("DIAGNOSE a second driver", async () => {
    const second = await startHelper();
    for (const [name, h] of [["second", second], ["first", live!.helper], ["second", second]] as const) {
      const t = performance.now();
      const r = await h.frame(1280).then((f) => `${f.width}x${f.height}`, (e: Error) => e.message);
      console.log(`${name}: ${r} in ${Math.round(performance.now() - t)} ms`);
    }
    await second.stop();
  }, 60_000);
});
