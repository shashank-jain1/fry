import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { Theme } from "./theme.js";

const LOGO = [
  "███████ ██████  ██    ██",
  "██      ██   ██  ██  ██ ",
  "█████   ██████    ████  ",
  "██      ██   ██    ██   ",
  "██      ██   ██    ██   ",
];

export interface BannerInfo {
  version: string;
  model: string;
  cwd: string;
  session: string;
  notice?: string;
  /** A friendly getting-started line, e.g. how to leave the demo model. */
  hint?: string;
  /** The keys shown in the last line, when they are rebound (Phase 6 §5.2). */
  keys?: { mode: string; interrupt: string; quit: string };
}

/** The startup banner: a gradient logo, then the facts that matter for this session. */
export class Banner implements Component {
  private cache?: { width: number; lines: string[] };

  constructor(
    private readonly theme: Theme,
    private info: BannerInfo,
  ) {}

  update(info: Partial<BannerInfo>): void {
    this.info = { ...this.info, ...info };
    this.invalidate();
  }

  render(width: number): string[] {
    if (this.cache?.width === width) return this.cache.lines;
    const t = this.theme;
    const lines: string[] = [""];
    const logoWidth = visibleWidth(LOGO[0]!);

    if (width >= logoWidth + 4) {
      for (let row = 0; row < LOGO.length; row++) {
        // Shift each row a little so the gradient runs diagonally, like heat rising.
        lines.push(`  ${t.gradient(LOGO[row]!, undefined, undefined, row * 0.06, { bold: true })}`);
      }
      lines.push("");
    }

    const title = `${t.gradient("fry", undefined, undefined, 0, { bold: true })} ${t.fg("muted", `v${this.info.version}`)}  ${t.fg("faint", "coding agent · personal assistant")}`;
    lines.push(`  ${title}`);
    const dot = t.fg("faint", " · ");
    lines.push(`  ${t.fg("accent", "◆")} ${t.fg("text", this.info.model, { bold: true })}${dot}${t.fg("muted", this.info.cwd)}${dot}${t.fg("faint", this.info.session)}`);
    if (this.info.notice) lines.push(...wrap(this.info.notice, width - 6).map((l, i) => `  ${t.fg("warning", i === 0 ? "!" : " ")} ${t.fg("warning", l)}`));
    if (this.info.hint) lines.push(...wrap(this.info.hint, width - 6).map((l, i) => `  ${t.fg("gold", i === 0 ? "✦" : " ")} ${highlightCommands(t, l)}`));
    const key = (k: string) => t.fg("muted", k);
    const keys = this.info.keys ?? { mode: "shift+tab", interrupt: "esc", quit: "ctrl+c" };
    const bound = (k: string, what: string) => (k === "unbound" ? "" : `${t.fg("faint", " · ")}${key(k)}${t.fg("faint", what)}`);
    lines.push(`  ${t.fg("faint", "")}${key("/help")}${t.fg("faint", " commands · ")}${key("/model")}${t.fg("faint", " models & agents")}${bound(keys.mode, " mode")}${bound(keys.interrupt, " interrupt")}${bound(keys.quit === "unbound" ? keys.quit : `${keys.quit} ×2`, " quit")}`);
    lines.push("");

    const fitted = lines.map((l) => truncateToWidth(l, width));
    this.cache = { width, lines: fitted };
    return fitted;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

/** Break text into lines of at most `width` columns at spaces. */
function wrap(text: string, width: number): string[] {
  const max = Math.max(width, 20);
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line && visibleWidth(line) + 1 + visibleWidth(word) > max) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

/** Slash commands and agent refs stand out in a hint. */
function highlightCommands(t: Theme, text: string): string {
  return text
    .split(/(\/[a-z]+|agent\/[\w.-]+)/g)
    .map((part, i) => (i % 2 === 1 ? t.fg("gold", part, { bold: true }) : t.fg("muted", part)))
    .join("");
}
