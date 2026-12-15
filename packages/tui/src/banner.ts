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
    lines.push(`  ${t.fg("accent", "◆")} ${t.fg("text", this.info.model)}${dot}${t.fg("muted", this.info.cwd)}${dot}${t.fg("faint", this.info.session)}`);
    if (this.info.notice) lines.push(`  ${t.fg("warning", "!")} ${t.fg("warning", this.info.notice)}`);
    lines.push(`  ${t.fg("faint", "/help for commands · esc to interrupt · ctrl+c twice to quit")}`);
    lines.push("");

    const fitted = lines.map((l) => truncateToWidth(l, width));
    this.cache = { width, lines: fitted };
    return fitted;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}
