import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { qrLines, qrMatrix } from "../src/qr.js";

// Matrices made by `qrencode -l L -8 -m 0 -t ASCII <text>` (libqrencode 4).
const fixtures = JSON.parse(readFileSync(new URL("./qr-fixtures.json", import.meta.url), "utf8")) as Record<string, string[]>;

const bits = (m: boolean[][]) => m.map((row) => row.map((v) => (v ? "1" : "0")).join(""));

/** The mask a code uses, read from its first copy of the format bits. */
function maskOf(rows: string[]): number {
  const at = (x: number, y: number) => (rows[y]![x] === "1" ? 1 : 0);
  const order: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  const f = order.reduce((acc, [x, y], i) => acc | (at(x, y) << i), 0) ^ 0x5412;
  return (f >> 10) & 7;
}

describe("qr", () => {
  for (const [text, expected] of Object.entries(fixtures)) {
    it(`matches qrencode for ${text.length} bytes (${expected.length}×${expected.length})`, () => {
      // Versions 2–6 end in 7 unused modules, which qrencode leaves unmasked; they can tip the
      // choice of mask, so the comparison uses the mask qrencode chose.
      expect(bits(qrMatrix(text, "L", maskOf(expected)))).toEqual(expected);
    });
  }

  it("chooses the same mask as qrencode where no unused modules differ", () => {
    for (const text of ["Hello", "x".repeat(150)]) expect(bits(qrMatrix(text))).toEqual(fixtures[text]);
  });

  it("fits a /remote link in a small code", () => {
    const m = qrMatrix(`http://192.168.1.23:51234/#k=${"a".repeat(43)}`);
    expect(m.length).toBeLessThanOrEqual(37);
  });

  it("draws two rows per line with explicit colours", () => {
    const lines = qrLines("Hello");
    // 21 modules plus a quiet zone of 2 on each side: 25 wide, 13 lines.
    expect(lines).toHaveLength(13);
    expect(lines[0]!.replace(/\x1b\[[0-9;]*m/g, "")).toHaveLength(25);
  });
});
