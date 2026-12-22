import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { macVoices, speechDispatcherVoices } from "@fry/live";
import { afterAll, describe, expect, it } from "vitest";
import type { AssistantConfig } from "../src/assistant/assistant.js";
import { type Asker, askSetup, type Choice, downloadModel, terminalAsker } from "../src/assistant/setup.js";

const dir = mkdtempSync(join(tmpdir(), "fry-hey-setup-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Answers each question by the start of a label; "" takes what is marked, undefined leaves. */
function answers(...list: (string | undefined)[]) {
  const asked: string[] = [];
  let left = false;
  const ask: Asker = {
    left: () => left,
    async choose<T>(question: string, choices: readonly Choice<T>[], opts: { at?: number } = {}) {
      asked.push(question);
      const said = list.shift();
      left = said === undefined;
      if (said === undefined) return undefined;
      const found = said === "" ? choices[opts.at ?? 0] : choices.find((c) => c.label.startsWith(said));
      if (!found) throw new Error(`"${question}" has no "${said}": ${choices.map((c) => c.label).join(", ")}`);
      return found.value;
    },
    async text() {
      return list.shift();
    },
  };
  return { ask, asked };
}

const run = (config: AssistantConfig, list: (string | undefined)[], more: { model?: string; local?: boolean; login?: boolean; gemini?: boolean } = {}) => {
  const { ask, asked } = answers(...list);
  return askSetup({ ask, print: () => {}, config, voices: async () => [{ name: "Ava (Premium)", about: "American" }, { name: "Daniel", about: "British" }], speaker: () => ({ say: async () => {}, cancel: () => {} }), local: more.local ?? true, login: more.login ?? true, ...(more.model ? { model: more.model } : {}), ...(more.gemini !== undefined ? { gemini: more.gemini } : {}) }).then((got) => ({ got, asked }));
};

describe("fry hey setup", () => {
  it("is done with Enter alone", async () => {
    const { got, asked } = await run({}, ["", "", "", "", "", "", ""], { model: "agent/claude" });
    expect(got).toEqual({ config: { voice: "Ava (Premium)", ask: "risky", replies: "needed", look: "glow", model: "agent/claude/sonnet", setUp: true }, login: true });
    expect(asked).toHaveLength(7);
  });

  it("keeps what was chosen, and marks it the next time", async () => {
    const first = await run({ followUpSeconds: 4 }, ["No voice", "Manual", "Another", "hey Jarvis!", "A small orb", "No"]);
    expect(first.got).toEqual({ config: { followUpSeconds: 4, speak: false, ask: "everything", names: ["jarvis"], look: "orb", setUp: true }, login: false });
    const again = await run(first.got!.config, ["", "", "", "", "No"]);
    expect(again.got!.config).toEqual(first.got!.config);
    const key = await run(first.got!.config, ["The computer's", "Automatic", "After", "No name", "Light", "No"]);
    expect(key.got!.config).toEqual({ followUpSeconds: 4, ask: "risky", replies: "always", listen: "hotkey", names: ["jarvis"], look: "glow", setUp: true });
  });

  it("asks twice before it never asks again", async () => {
    expect((await run({}, ["", "Hands off", "No, ask", "", "", "", "No"])).got!.config.ask).toBe("risky");
    expect((await run({}, ["", "Hands off", "Yes, never", "", "", "", "No"])).got!.config.ask).toBe("nothing");
  });

  it("changes nothing when the user leaves, at any question", async () => {
    for (let i = 0; i < 6; i++) expect((await run({}, [...Array<string>(i).fill(""), undefined])).got, `question ${i + 1}`).toBeUndefined();
  });

  it("does not ask for a name where it cannot listen for one", async () => {
    expect((await run({}, ["", "", "", "", "No"], { local: false })).asked).not.toContain("What do you say to wake it?");
  });

  it("offers Gemini Live only where it can be used, and says where the sound goes", async () => {
    expect((await run({}, ["", "", "", "", "", "No"])).asked).not.toContain("How should Fry understand you?");
    expect((await run({}, ["", "", "", "", "", "", "No"], { gemini: false })).got!.config.engine).toBe("local");
    const chosen = await run({}, ["", "", "", "Gemini", "", "", "No"], { gemini: true });
    expect(chosen.got!.config.engine).toBe("gemini");
  });

  it("is steered with the arrow keys, and plays what is marked", async () => {
    const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode: () => {} });
    let shown = "";
    const output = { columns: 60, write: (s: string) => ((shown += s), true) };
    const ask = terminalAsker(input as never, output as never);
    const moved: string[] = [];
    const picked = ask.choose("Which?", [{ label: "One", value: "1" }, { label: "Two", hint: "x".repeat(100), value: "2" }, { label: "Three", value: "3" }], { onMove: (v) => moved.push(v) });
    input.write("\u001b[B\u001b[B\u001b[B\u001b[A ");
    await new Promise((r) => setTimeout(r, 10));
    input.write("2\r");
    expect(await picked).toBe("2");
    expect(moved).toEqual(["1", "2", "3", "1", "3", "3", "2"]);
    // No line is wider than the window: a wrapped one would be drawn over.
    for (const line of shown.replace(/\u001b\[[?\d]*[a-zA-Z]/g, "").split(/[\r\n]+/)) expect(line.length).toBeLessThanOrEqual(60);
    const gone = ask.choose("Again?", [{ label: "One", value: undefined }]);
    input.write("\u001b");
    expect(await gone).toBeUndefined();
    expect(ask.left()).toBe(true);
  });
});

describe("what setup gets", () => {
  it("offers English voices, the most natural first, and none of the joke ones", () => {
    const listing = "Albert              en_US    # Hello! My name is Albert.\nAva (Premium)       en_US    # Hello!\nBad News            en_US    # Hello!\nDaniel              en_GB    # Hello!\nEddy (English (US)) en_US    # Hello!\nKate (Enhanced)     en_GB    # Hello!\nRishi               en_IN    # Hello!\nSamantha            en_US    # Hello!\nThomas              fr_FR    # Bonjour!\n";
    expect(macVoices(listing).map((v) => `${v.name}: ${v.about}`)).toEqual(["Ava (Premium): American, very natural", "Kate (Enhanced): British, natural", "Samantha: American", "Daniel: British", "Rishi: Indian"]);
    expect(speechDispatcherVoices("   NAME   LANGUAGE   VARIANT\n   English (America)      en-US     none\n   English (America)+Adam      en-US     Adam\n   French      fr     none\n")).toEqual([{ name: "English (America)", about: "en-US" }]);
  });

  it("keeps the speech model only when it is the right file", async () => {
    const file = join(dir, "whisper/model.bin");
    const arrives = (text: string) => async (args: string[]) => (writeFileSync(args[args.indexOf("-o") + 1]!, text), true);
    const right = createHash("sha256").update("model").digest("hex");
    expect(await downloadModel(file, arrives("something else"), right)).toContain("not the file Fry knows");
    expect(await downloadModel(file, async () => false, right)).toContain("did not finish");
    expect([existsSync(file), existsSync(`${file}.part`)]).toEqual([false, false]);
    expect(await downloadModel(file, arrives("model"), right)).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("model");
  });
});
