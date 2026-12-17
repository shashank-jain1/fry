import {
  type Color,
  colorToRgb,
  getTerminalColorMode,
  type MarkdownTheme,
  mixColors,
  parseColor,
  rgbColor,
  type SelectListTheme,
  styleText,
  type TerminalColorMode,
  type TextStyle,
} from "@earendil-works/pi-tui";

/** Convert once to sRGB so per-frame styling stays cheap. */
function solid(spec: string): Color {
  const { r, g, b } = colorToRgb(parseColor(spec));
  return rgbColor(r, g, b);
}

export interface Palette {
  /** Hot oil: the brand gradient runs from ember to gold. */
  ember: Color;
  gold: Color;
  accent: Color;
  text: Color;
  muted: Color;
  faint: Color;
  user: Color;
  userBg: Color;
  success: Color;
  warning: Color;
  error: Color;
  thinking: Color;
  code: Color;
  link: Color;
  /** Dark text on bright pills, and the dim pill background. */
  ink: Color;
  panel: Color;
}

export const PALETTE: Palette = {
  ember: solid("#ff5f2e"),
  gold: solid("#ffc93c"),
  accent: solid("#ff9a3c"),
  text: solid("#e8e6e3"),
  muted: solid("#9a958f"),
  faint: solid("#5f5a55"),
  user: solid("#8fc7ff"),
  userBg: solid("#1d2530"),
  success: solid("#7fd88f"),
  warning: solid("#ffcf5c"),
  error: solid("#ff6b6b"),
  thinking: solid("#b39ddb"),
  code: solid("#ffd59a"),
  link: solid("#7cc4ff"),
  ink: solid("#1b120c"),
  panel: solid("#2a221d"),
};

/** A theme's colours, or none at all: what `Theme.use` swaps in. */
export interface ThemeColors {
  name: string;
  palette: Palette;
  /** Draw no colour, only bold, italic and the like (the `plain` theme, and NO_COLOR). */
  colorless?: boolean;
}

/**
 * Styles text with the current palette. Components keep a reference to one Theme and read its
 * colours on every render, so `use` changes the colours of everything on screen at once: the
 * caller only has to invalidate cached lines and redraw.
 */
export class Theme {
  readonly mode: TerminalColorMode;
  private current: Palette;
  private noColor: boolean;
  private themeName: string;

  constructor(palette: Palette = PALETTE, mode: TerminalColorMode = getTerminalColorMode(), opts: { name?: string; colorless?: boolean } = {}) {
    this.current = palette;
    this.mode = mode;
    this.noColor = opts.colorless ?? false;
    this.themeName = opts.name ?? "fry";
  }

  get palette(): Palette {
    return this.current;
  }

  get colorless(): boolean {
    return this.noColor;
  }

  /** The name of the theme in use, e.g. "fry" or "fry-light". */
  get name(): string {
    return this.themeName;
  }

  /** Swap the colours in place. */
  use(colors: ThemeColors): void {
    this.current = colors.palette;
    this.noColor = colors.colorless ?? false;
    this.themeName = colors.name;
  }

  /** The colours in use now, to restore later (the /theme picker's esc). */
  colors(): ThemeColors {
    return { name: this.themeName, palette: this.current, colorless: this.noColor };
  }

  style(text: string, style: TextStyle): string {
    if (text.length === 0) return text;
    if (this.noColor) {
      const { fg: _fg, bg: _bg, ...attrs } = style;
      return styleText(text, attrs, this.mode);
    }
    return styleText(text, style, this.mode);
  }

  fg(color: keyof Palette, text: string, attrs: Omit<TextStyle, "fg"> = {}): string {
    return this.style(text, { ...attrs, fg: this.palette[color] });
  }

  /** Text on a coloured block, padded by a space each side: the status line's segments. */
  pill(text: string, bg: keyof Palette, fg: keyof Palette = "ink", bold = true): string {
    // Without colour a pill is drawn in reverse video, so the segments still stand out.
    if (this.noColor) return this.style(` ${text} `, { inverse: true, bold });
    return this.style(` ${text} `, { bg: this.palette[bg], fg: this.palette[fg], bold });
  }

  bold(text: string): string {
    return this.style(text, { bold: true });
  }

  /** Colour each character along a gradient. `shift` slides the gradient for animation. */
  gradient(text: string, from: Color = this.palette.ember, to: Color = this.palette.gold, shift = 0, attrs: Omit<TextStyle, "fg"> = {}): string {
    if (this.noColor) return this.style(text, attrs);
    const chars = [...text];
    const span = Math.max(chars.length - 1, 1);
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      if (ch === " ") {
        out += ch;
        continue;
      }
      const t = (((i / span + shift) % 1) + 1) % 1;
      // Ping-pong so a sliding gradient has no hard seam.
      const k = t < 0.5 ? t * 2 : 2 - t * 2;
      out += styleText(ch, { ...attrs, fg: mixColors(from, to, k) }, this.mode);
    }
    return out;
  }

  /** A highlight that sweeps across the text: used by the working indicator. */
  shimmer(text: string, position: number, base: Color = this.palette.accent, glow: Color = this.palette.gold): string {
    const chars = [...text];
    let out = "";
    for (let i = 0; i < chars.length; i++) {
      const distance = Math.abs(i - position);
      const k = Math.max(0, 1 - distance / 3);
      if (this.noColor) {
        out += k > 0.6 ? styleText(chars[i]!, { bold: true }, this.mode) : chars[i]!;
        continue;
      }
      out += styleText(chars[i]!, { fg: mixColors(base, glow, k), bold: k > 0.6 }, this.mode);
    }
    return out;
  }

  markdown(): MarkdownTheme {
    return {
      heading: (t) => this.style(t, { fg: this.palette.gold, bold: true }),
      link: (t) => this.style(t, { fg: this.palette.link, underline: true }),
      linkUrl: (t) => this.fg("muted", t),
      code: (t) => this.fg("code", t),
      codeBlock: (t) => this.fg("text", t),
      codeBlockBorder: (t) => this.fg("faint", t),
      quote: (t) => this.style(t, { fg: this.palette.muted, italic: true }),
      quoteBorder: (t) => this.fg("faint", t),
      hr: (t) => this.fg("faint", t),
      listBullet: (t) => this.fg("accent", t),
      bold: (t) => this.style(t, { bold: true }),
      italic: (t) => this.style(t, { italic: true }),
      strikethrough: (t) => this.style(t, { strikethrough: true }),
      underline: (t) => this.style(t, { underline: true }),
    };
  }

  selectList(): SelectListTheme {
    return {
      selectedPrefix: (t) => this.fg("accent", t, { bold: true }),
      selectedText: (t) => this.fg("gold", t, { bold: true }),
      description: (t) => this.fg("muted", t),
      scrollInfo: (t) => this.fg("faint", t),
      noMatch: (t) => this.fg("muted", t),
    };
  }
}
