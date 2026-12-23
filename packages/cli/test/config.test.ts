import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { withProjectSettings } from "../src/config.js";
import { qualityFrom } from "../src/quality.js";

function project(settings: object): string {
  const dir = mkdtempSync(join(tmpdir(), "fry-cfg-"));
  mkdirSync(join(dir, ".fry"));
  writeFileSync(join(dir, ".fry", "settings.json"), JSON.stringify(settings));
  return dir;
}

describe("project settings and trust", () => {
  const settings = { mode: "full", permissions: { allow: ["Bash(npm test)"], deny: ["Bash(rm *)"] } };

  it("an untrusted folder can only tighten permissions", () => {
    const { config, ignored } = withProjectSettings({ permissions: { allow: ["Read"] } }, project(settings));
    expect(config.permissions).toEqual({ allow: ["Read"], ask: [], deny: ["Bash(rm *)"] });
    expect(config.mode).toBeUndefined();
    expect(ignored).toEqual(["1 allow rule(s)", 'mode "full"']);
  });

  it("a trusted folder's allow rules and mode apply, but the user's own mode wins", () => {
    const dir = project(settings);
    const trusted = withProjectSettings({ permissions: { allow: ["Read"] } }, dir, true);
    expect(trusted.config.permissions?.allow).toEqual(["Read", "Bash(npm test)"]);
    expect(trusted.config.mode).toBe("full");
    expect(trusted.ignored).toEqual([]);
    expect(withProjectSettings({ mode: "ask" }, dir, true).config.mode).toBe("ask");
  });
});

describe("quality settings", () => {
  it("come as an object, a list or a flag, and refuse names that do not exist", () => {
    expect(qualityFrom({})).toMatchObject({ proof: true, sendBack: false });
    expect(qualityFrom({ quality: { checks: true, proof: false } })).toMatchObject({ proof: false, checks: true, sendBack: false });
    expect(qualityFrom({ quality: "all" }, "none")).toMatchObject({ checks: false });
    expect(() => qualityFrom({ quality: { chekcs: true } as never })).toThrow(/chekcs/);
  });
  it("are taken from a project only when it is trusted", () => {
    const dir = mkdtempSync(join(tmpdir(), "fry-q-"));
    mkdirSync(join(dir, ".fry"));
    writeFileSync(join(dir, ".fry", "settings.json"), JSON.stringify({ quality: "all" }));
    expect(withProjectSettings({}, dir, false)).toMatchObject({ config: {}, ignored: ["quality"] });
    expect(withProjectSettings({}, dir, false).config.quality).toBeUndefined();
    expect(withProjectSettings({}, dir, true).config.quality).toBe("all");
  });
});
