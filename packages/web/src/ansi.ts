/** Terminal output as styled runs, for bash cards (Phase 7 §5.2). No DOM; tested in Node. */

export interface Run {
  text: string;
  /** A palette index 0–15, or a CSS colour for 256-colour and true-colour codes. */
  fg?: number | string;
  bg?: number | string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

type Style = Omit<Run, "text">;

function xterm256(n: number): number | string {
  if (n < 16) return n;
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  const i = n - 16;
  const level = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return `rgb(${level(Math.floor(i / 36))},${level(Math.floor(i / 6) % 6)},${level(i % 6)})`;
}

function applySgr(style: Style, params: number[]): Style {
  const s: Style = { ...style };
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (p === 0) {
      for (const k of Object.keys(s)) delete s[k as keyof Style];
    } else if (p === 1) s.bold = true;
    else if (p === 2) s.dim = true;
    else if (p === 3) s.italic = true;
    else if (p === 4) s.underline = true;
    else if (p === 22) {
      delete s.bold;
      delete s.dim;
    } else if (p === 23) delete s.italic;
    else if (p === 24) delete s.underline;
    else if (p >= 30 && p <= 37) s.fg = p - 30;
    else if (p >= 90 && p <= 97) s.fg = p - 90 + 8;
    else if (p === 39) delete s.fg;
    else if (p >= 40 && p <= 47) s.bg = p - 40;
    else if (p >= 100 && p <= 107) s.bg = p - 100 + 8;
    else if (p === 49) delete s.bg;
    else if ((p === 38 || p === 48) && params[i + 1] === 5 && params[i + 2] !== undefined) {
      s[p === 38 ? "fg" : "bg"] = xterm256(params[i + 2]!);
      i += 2;
    } else if ((p === 38 || p === 48) && params[i + 1] === 2 && params[i + 4] !== undefined) {
      const [r, g, b] = [params[i + 2]!, params[i + 3]!, params[i + 4]!].map((v) => Math.max(0, Math.min(255, v)));
      s[p === 38 ? "fg" : "bg"] = `rgb(${r},${g},${b})`;
      i += 4;
    }
  }
  return s;
}

/**
 * Split terminal text into styled runs. Colour and style codes are applied; every other escape
 * sequence and control character is dropped. A carriage return keeps only what follows it on
 * the line, as a terminal would show progress bars.
 */
export function parseAnsi(input: string): Run[] {
  const lines = input.split("\n").map((line) => {
    const cr = line.replace(/\r+$/, "").lastIndexOf("\r");
    return cr >= 0 ? line.slice(cr + 1) : line;
  });
  const text = lines.join("\n");
  const runs: Run[] = [];
  let style: Style = {};
  let buf = "";
  const push = () => {
    if (buf) runs.push({ text: buf, ...style });
    buf = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\x1b") {
      const csi = /^\x1b\[([0-9;?]*)([ -/]*)([@-~])/.exec(text.slice(i, i + 64));
      if (csi) {
        if (csi[3] === "m" && !csi[1]!.includes("?")) {
          push();
          style = applySgr(style, csi[1] === "" ? [0] : csi[1]!.split(";").map((n) => Number(n) || 0));
        }
        i += csi[0].length - 1;
        continue;
      }
      const osc = /^\x1b\][^\x07\x1b]*(\x07|\x1b\\)/.exec(text.slice(i, i + 4096));
      if (osc) {
        i += osc[0].length - 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "\t") {
      buf += "  ";
      continue;
    }
    const code = ch.charCodeAt(0);
    if ((code < 0x20 && ch !== "\n") || code === 0x7f) continue;
    buf += ch;
  }
  push();
  return runs;
}

/** Text without any escapes. */
export function stripAnsi(input: string): string {
  return parseAnsi(input)
    .map((r) => r.text)
    .join("");
}
