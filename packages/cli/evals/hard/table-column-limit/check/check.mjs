const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const colour = /\x1b\[[0-9;]*m/g;
const plain = (text) => text.replace(colour, "");
/** Enough for the characters used here. */
const width = (text) => [...plain(text)].reduce((n, c) => n + (c === "\u0301" ? 0 : /[\u3041-\u9fff\u{1f300}-\u{1faff}]/u.test(c) ? 2 : 1), 0);

// cell, what is visible of it, the colour code that has to be there still
const cells = [
  ["Berlin", "Berlin"],
  ["abcdefghijklmnopqrstuvwx", "abcdefghijklmnopqrstuvwx"],
  ["abcdefghijklmnopqrstuvwxy", "abcdefghijklmnopqrstuvw…"],
  ["\x1b[32mabcdefghijklmnopqrstuvwx\x1b[0m", "abcdefghijklmnopqrstuvwx", "\x1b[32m"],
  ["\x1b[31mabcdefghijklmnopqrstuvwxyz\x1b[0m", "abcdefghijklmnopqrstuvw…", "\x1b[31m"],
  ["\x1b[1m\x1b[33mslow\x1b[0m,abcdefghijklmnopqrstuvwxyz", "slow,abcdefghijklmnopqr…", "\x1b[33m"],
  ["北海道札幌市中央区北一条", "北海道札幌市中央区北一条"],
  ["北海道札幌市中央区北一条西二丁目", "北海道札幌市中央区北一…"],
  ["x北海道札幌市中央区北一条西二丁目", "x北海道札幌市中央区北一…"],
  ["Release-🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀-is-out", "Release-🚀🚀🚀🚀🚀🚀🚀…"],
  ["e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301", "e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301e\u0301"],
];

async function main() {
  const { renderTable } = await import("../src/table.js");
  const small = renderTable(["city", "name"], [["Berlin", "Ada"], ["東京", "Kenji"]]);
  if (small !== "city   | name \n-------+------\nBerlin | Ada  \n東京   | Kenji") fail("a table without long cells looks different now");

  for (const [cell, visible, code] of cells) {
    const name = JSON.stringify(cell);
    for (const [header, row] of [[["one", "two"], [cell, "x"]], [["one", "two"], ["x", cell]], [[cell, "two"], ["x", "y"]]]) {
      const text = renderTable(header, [row]);
      const lines = text.split("\n");
      const at = [...header, ...row].indexOf(cell);
      const parts = lines[at < 2 ? 0 : 2].split(" | ");
      const shown = parts[at % 2];
      if (plain(shown).trimEnd() !== visible) fail(`the cell ${name} is shown as ${JSON.stringify(plain(shown).trimEnd())}, not ${JSON.stringify(visible)}`);
      if (new Set(lines.map(width)).size !== 1) fail(`the lines of a table with the cell ${name} are not equally wide`);
      if (width(shown) > 24) fail(`the column of the cell ${name} is ${width(shown)} wide`);
      if (code && !shown.includes(code)) fail(`the cell ${name} lost its colour`);
      for (const part of parts) if ((part.match(colour) ?? ["\x1b[0m"]).at(-1) !== "\x1b[0m") fail(`the colour of the cell ${name} runs on into the next one`);
    }
  }
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
