import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LiveController } from "@fry/live";
import { afterAll, expect, it } from "vitest";
import { FakeHelper, mailApp } from "../../live/test/fake-helper.js";
import { reportPage, tryReport } from "../src/try-report.js";

const dir = mkdtempSync(join(tmpdir(), "fry-try-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("keeps the pictures the report speaks of, on one page that loads nothing else", async () => {
  const helper = new FakeHelper([mailApp()]);
  const controller = new LiveController(helper, { apps: "all", previewMs: 0 });
  await controller.init();
  const report = tryReport(dir, "abc", () => ({ controller }) as never);
  expect(report.finish({ asked: "x", said: "y" })).toBeUndefined();
  const run = (args: object) => report.tool.execute(args as never, { state: {}, signal: new AbortController().signal } as never);
  await expect(run({ caption: "The page" })).rejects.toThrow("No page is open");
  const out = await run({ caption: 'The mail with <b>no</b> "To"', app: "geary" });
  expect(out.content).toBe("Kept as picture 1.");
  const page = readFileSync(report.finish({ asked: "Send an empty mail", said: "## Seen\n- **It sends** it `a<b` <script>alert(1)</script>" })!, "utf8");
  expect(page).toContain("iVBORw0KGgo=");
  expect(page).toContain("Send an empty mail");
  expect(page).not.toMatch(/<script|<b>|https?:/);
  expect(page).toContain("<strong>Seen</strong>\n• <strong>It sends</strong> it <code>a&#60;b</code> &#60;script");
  expect(page).toContain("default-src 'none'");
  expect(reportPage({ asked: "a", said: "b", at: new Date(), pictures: [{ caption: "c", mimeType: 'image/png" onerror="x', data: '"><x' }] })).not.toMatch(/onerror|"><x/);
});
