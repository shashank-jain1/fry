/**
 * Built-in themes and the user's own (Phase 6 §5.1). A user theme is
 * `<configDir>/themes/<name>.json`: `{ "extends": "fry", "colors": { "accent": "#7aa2f7" } }`.
 * Mistakes in it are reported as warnings and the rest of the theme still loads.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type Color, colorToRgb, parseColor, rgbColor, indexedColor } from "@earendil-works/pi-tui";
import { PALETTE, type Palette, type ThemeColors } from "./theme.js";

export interface ThemeInfo extends ThemeColors {
  /** One line for the /theme picker. */
  description: string;
  /** "built-in", or the file the theme came from. */
  source: string;
}

function solid(spec: string): Color {
  const { r, g, b } = colorToRgb(parseColor(spec));
  return rgbColor(r, g, b);
}

function palette(spec: Record<keyof Palette, string>): Palette {
  return Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, solid(v)])) as unknown as Palette;
}

/** For light terminal backgrounds: the same hues, darker, with light text on the pills. */
const LIGHT: Palette = palette({
  ember: "#d9480f",
  gold: "#b7791f",
  accent: "#c2410c",
  text: "#1f1b18",
  muted: "#6b635c",
  faint: "#a39b94",
  user: "#1d4ed8",
  userBg: "#e6edf7",
  success: "#2f855a",
  warning: "#a16207",
  error: "#c53030",
  thinking: "#6b46c1",
  code: "#9c4221",
  link: "#2b6cb0",
  ink: "#fffaf5",
  panel: "#efe6dd",
});

/** Bright, saturated colours on black: for low-contrast screens and low vision. */
const CONTRAST: Palette = palette({
  ember: "#ff5f00",
  gold: "#ffff00",
  accent: "#ffaf00",
  text: "#ffffff",
  muted: "#d0d0d0",
  faint: "#a8a8a8",
  user: "#00d7ff",
  userBg: "#1c1c1c",
  success: "#00ff5f",
  warning: "#ffff00",
  error: "#ff3030",
  thinking: "#d7afff",
  code: "#ffd75f",
  link: "#5fd7ff",
  ink: "#000000",
  panel: "#303030",
});

export const BUILTIN_THEMES: readonly ThemeInfo[] = [
  { name: "fry", palette: PALETTE, description: "dark, ember to gold (default)", source: "built-in" },
  { name: "fry-light", palette: LIGHT, description: "for light terminal backgrounds", source: "built-in" },
  { name: "contrast", palette: CONTRAST, description: "high contrast", source: "built-in" },
  { name: "plain", palette: PALETTE, colorless: true, description: "no colour (used when NO_COLOR is set)", source: "built-in" },
];

const COLOR_NAMES = Object.keys(PALETTE) as (keyof Palette)[];

/** A palette colour from a theme file: "#rgb", "#rrggbb", "oklch(…)", "okhsl(…)", or a 256-colour index. */
export function parseThemeColor(value: unknown): Color | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 255 ? indexedColor(value) : undefined;
  if (typeof value !== "string") return undefined;
  try {
    return parseColor(value.trim());
  } catch {
    return undefined;
  }
}

export interface LoadedThemes {
  themes: ThemeInfo[];
  warnings: string[];
}

/**
 * The built-in themes, then every `<themesDir>/*.json`. A theme may extend a built-in theme or
 * another user theme; it extends `fry` when it names none.
 */
export function loadThemes(themesDir?: string): LoadedThemes {
  const themes: ThemeInfo[] = [...BUILTIN_THEMES];
  const warnings: string[] = [];
  if (!themesDir || !existsSync(themesDir)) return { themes, warnings };
  let files: string[];
  try {
    files = readdirSync(themesDir).filter((f) => f.endsWith(".json")).sort();
  } catch (error) {
    return { themes, warnings: [`Could not read ${themesDir}: ${error instanceof Error ? error.message : String(error)}`] };
  }
  const raw = new Map<string, { path: string; data: Record<string, unknown> }>();
  for (const file of files) {
    const path = join(themesDir, file);
    const name = basename(file, ".json");
    if (BUILTIN_THEMES.some((t) => t.name === name)) {
      warnings.push(`Theme ${path}: "${name}" is a built-in theme's name, so the file is skipped. Rename it.`);
      continue;
    }
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("expected an object");
      raw.set(name, { path, data: data as Record<string, unknown> });
    } catch (error) {
      warnings.push(`Theme ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const resolved = new Map<string, ThemeInfo>();
  const resolve = (name: string, chain: string[]): ThemeInfo | undefined => {
    const builtin = BUILTIN_THEMES.find((t) => t.name === name);
    if (builtin) return builtin;
    const done = resolved.get(name);
    if (done) return done;
    const entry = raw.get(name);
    if (!entry) return undefined;
    if (chain.includes(name)) {
      warnings.push(`Theme ${entry.path}: "extends" goes round in a circle (${[...chain, name].join(" → ")}); using fry as its base.`);
      return undefined;
    }
    const { path, data } = entry;
    let base: ThemeInfo = BUILTIN_THEMES[0]!;
    if (data.extends !== undefined) {
      const parent = typeof data.extends === "string" ? resolve(data.extends, [...chain, name]) : undefined;
      if (parent) base = parent;
      else if (!chain.includes(String(data.extends))) warnings.push(`Theme ${path}: it extends "${String(data.extends)}", which is not a theme; using fry as its base.`);
    }
    const colors = { ...base.palette };
    const given = data.colors ?? {};
    if (typeof given !== "object" || Array.isArray(given) || given === null) {
      warnings.push(`Theme ${path}: "colors" should be an object of colour names to values.`);
    } else {
      for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
        if (!COLOR_NAMES.includes(key as keyof Palette)) {
          warnings.push(`Theme ${path}: "${key}" is not a colour name (the names are ${COLOR_NAMES.join(", ")}).`);
          continue;
        }
        const color = parseThemeColor(value);
        if (!color) {
          warnings.push(`Theme ${path}: ${key} = ${JSON.stringify(value)} is not a colour (use "#rrggbb", "#rgb" or 0–255).`);
          continue;
        }
        colors[key as keyof Palette] = color;
      }
    }
    for (const key of Object.keys(data)) {
      if (!["extends", "colors", "description"].includes(key)) warnings.push(`Theme ${path}: unknown field "${key}" ignored.`);
    }
    const info: ThemeInfo = {
      name,
      palette: colors,
      ...(base.colorless ? { colorless: true } : {}),
      description: typeof data.description === "string" ? data.description : `yours · extends ${base.name}`,
      source: path,
    };
    resolved.set(name, info);
    return info;
  };
  for (const name of raw.keys()) {
    const info = resolve(name, []);
    if (info) themes.push(info);
  }
  return { themes, warnings };
}

/**
 * The theme to start with: the one named (from the config), else `plain` when NO_COLOR is set,
 * else `fry`. A name that is not a theme falls back the same way, with a warning.
 */
export function pickTheme(themes: readonly ThemeInfo[], name: string | undefined, env: NodeJS.ProcessEnv = process.env): { theme: ThemeInfo; warning?: string } {
  const fallback = themes.find((t) => t.name === (env.NO_COLOR ? "plain" : "fry")) ?? BUILTIN_THEMES[0]!;
  if (!name) return { theme: fallback };
  const found = themes.find((t) => t.name === name);
  if (found) return { theme: found };
  return { theme: fallback, warning: `There is no theme called "${name}"; using ${fallback.name}. /theme lists them.` };
}
