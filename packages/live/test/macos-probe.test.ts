// Temporary: how often the driver misses a key press, with and without the light.
import { execFileSync } from "node:child_process";
import { it } from "vitest";
import { startHelper } from "../src/helper.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
it.skipIf(process.platform !== "darwin" || process.env.FRY_MAC_PROBE !== "1")("counts misses", async () => {
  const helper = await startHelper({ env: { ...process.env, FRY_ORB_MOTION: "1" } });
  let seen = 0;
  helper.onEvent((e) => e.event === "user-input" && seen++);
  await helper.startInput();
  await helper.takeover();
  const press = (linger: boolean) => execFileSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("CoreGraphics"); ObjC.import("Foundation"); const e = $.CGEventCreateKeyboardEvent($(), 56, true); const k = $.CGEventCreateKeyboardEvent($(), 124, true); $.CGEventPost(0, k);${linger ? " $.NSThread.sleepForTimeInterval(0.1);" : ""}`]);
  const orb = (state: string) => helper.shell("Orb", [JSON.stringify({ state, look: "glow" })]);
  for (const light of ["before", "on", "after", "on", "after"]) {
    if (light !== "before") await orb(light === "on" ? "working" : "asleep");
    await wait(600);
    for (const linger of [false, true]) {
      let missed = 0;
      for (let i = 0; i < 20; i++) {
        const had = seen;
        press(linger);
        for (let k = 0; k < 40 && seen === had; k++) await wait(25);
        if (seen === had) missed++;
        await wait(230);
      }
      console.log(`PROBE light ${light}, ${linger ? "the program stays a moment" : "the program ends at once"}: missed ${missed} of 20`);
    }
  }
  await helper.stop();
}, 240_000);
