import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AnyTool, pagePicture, ToolError } from "@fry/core";
import type { FryLive } from "@fry/live";

/**
 * Pictures of what /try saw (Phase 16 §1 B). The model says when and with which words; the picture is
 * taken by code at that moment, so it shows what was there. A page that needs nothing else is written
 * at the end. All of it stays on this computer.
 */
export interface TryReport {
  tool: AnyTool;
  /** Write the report and return its path; undefined when no picture was taken. */
  finish(words: { asked: string; said: string }): string | undefined;
}

const MOST = 20;

export function tryReport(dataDir: string, id: string, live: () => FryLive | undefined, now = new Date()): TryReport {
  const pictures: { caption: string; mimeType: string; data: string }[] = [];
  const tool: AnyTool = {
    name: "try_picture",
    description: "Keep a picture of the app or page as it is now, for the report the user reads. Take one of each thing you report, working or broken, at the moment it shows. You do not get the picture yourself.",
    parameters: {
      type: "object",
      properties: { caption: { type: "string", description: "What it shows, in one sentence" }, app: { type: "string", description: "The app's name; leave it out for the web page open in the page tool" } },
      required: ["caption"],
    },
    kind: "read",
    describe: (args: { caption: string }) => ({ subject: "own", paths: [], title: `Picture: ${args.caption}`, permission: "read" }),
    async execute(args: { caption: string; app?: string }, ctx) {
      if (pictures.length >= MOST) throw new ToolError(`The report has ${MOST} pictures already.`);
      const caption = args.caption.replace(/\s+/g, " ").trim().slice(0, 300);
      let image: { data: string; mimeType: string } | undefined;
      if (args.app) {
        const session = live();
        if (!session) throw new ToolError("Live control is not on, so there is no app to take a picture of.");
        image = (await session.controller.look(args.app, { pixels: true, imagesAllowed: true })).image;
      } else image = await pagePicture(ctx.state);
      if (!image) throw new ToolError(args.app ? `${args.app} cannot be shown as a picture.` : "No page is open in the page tool. For a desktop app, give its name.");
      pictures.push({ caption, mimeType: image.mimeType, data: image.data });
      return { content: `Kept as picture ${pictures.length}.`, details: { picture: pictures.length, caption } };
    },
  };
  return {
    tool,
    finish({ asked, said }) {
      if (pictures.length === 0) return undefined;
      const folder = join(dataDir, "tries");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, `${now.toLocaleString("sv-SE").slice(0, 16).replace(/[: ]/g, "-")}-${id}.html`);
      writeFileSync(file, reportPage({ asked, said, at: now, pictures }), { mode: 0o600 });
      return file;
    },
  };
}

const safe = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The little Markdown a report has, after everything else in it was made harmless. */
const words = (t: string) =>
  safe(t)
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/^#{1,4} (.+)$/gm, "<strong>$1</strong>")
    .replace(/^(\s*)[-*] /gm, "$1• ");

/** No scripts, nothing loaded from elsewhere, and the browser is told so. */
export function reportPage(r: { asked: string; said: string; at: Date; pictures: readonly { caption: string; mimeType: string; data: string }[] }): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>What Fry tried</title>
<style>
:root{color-scheme:light dark}
body{font:16px/1.55 system-ui,sans-serif;max-width:900px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:1.5rem;margin:0 0 4px}
.when{opacity:.65;margin:0 0 24px}
.said{white-space:pre-wrap;overflow-wrap:anywhere}
figure{margin:36px 0}
figcaption{font-weight:600;margin-bottom:10px}
code{font-size:.92em;background:#8882;border-radius:4px;padding:1px 4px}
img{display:block;max-width:100%;height:auto;border:1px solid #8884;border-radius:8px}
</style></head><body>
<h1>${safe(r.asked)}</h1>
<p class="when">${safe(r.at.toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" }))}</p>
<div class="said">${words(r.said)}</div>
${r.pictures.map((p, i) => `<figure><figcaption>${i + 1}. ${safe(p.caption)}</figcaption><img alt="${safe(p.caption)}" src="data:${/^image\/(png|jpeg|webp)$/.test(p.mimeType) ? p.mimeType : "image/png"};base64,${p.data.replace(/[^A-Za-z0-9+/=]/g, "")}"></figure>`).join("\n")}
</body></html>
`;
}
