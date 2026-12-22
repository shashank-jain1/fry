import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findOnPath, launchable } from "../src/index.js";

const root = mkdtempSync(join(tmpdir(), "fry launch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What `npm install -g` leaves on Windows: a shell script, a batch file, and the program itself. */
function npmGlobal(): string {
  const bin = join(root, "npm");
  mkdirSync(join(bin, "node_modules", "@openai", "codex", "bin"), { recursive: true });
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
  writeFileSync(join(bin, "node_modules", "@openai", "codex", "bin", "codex.js"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  writeFileSync(
    join(bin, "codex.cmd"),
    '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  writeFileSync(join(bin, "other.cmd"), "@echo off\r\necho [%~1] [%~2]\r\n");
  return bin;
}

describe("starting commands on Windows", () => {
  const bin = npmGlobal();
  const env = { PATH: bin, PATHEXT: ".exe;.cmd", ComSpec: "C:\\Windows\\System32\\cmd.exe" };

  it("finds the batch file, not the shell script beside it", () => {
    expect(findOnPath("codex", env, "win32")).toBe(join(bin, "codex.cmd"));
    expect(findOnPath("codex.cmd", env, "win32")).toBe(join(bin, "codex.cmd"));
  });

  it("starts the program inside an npm batch file, so any argument arrives as it is", () => {
    const odd = ['say "hi" & del %PATH%', "two\nlines", "back\\slash\\"];
    const l = launchable("codex", odd, env, "win32");
    expect(l.args[0]).toBe(join(bin, "node_modules", "@openai", "codex", "bin", "codex.js"));
    expect(l.windowsVerbatimArguments).toBeUndefined();
    expect(JSON.parse(execFileSync(l.file, l.args, { encoding: "utf8" }))).toEqual(odd);
  });

  it("starts other batch files through cmd.exe, and refuses what it could misread", () => {
    const l = launchable("other", ["a b", "c=d"], env, "win32");
    expect(l).toEqual({ file: env.ComSpec, args: ["/d", "/s", "/c", `""${join(bin, "other.cmd")}" "a b" "c=d""`], windowsVerbatimArguments: true });
    for (const bad of ['a" b', "a & calc", "a|b", "a > b", "%PATH%", "a\nb"]) expect(() => launchable("other", [bad], env, "win32"), bad).toThrow(/safely/);
  });

  it.runIf(process.platform === "win32")("runs such a batch file for real", () => {
    const { file, args, ...how } = launchable("other", ["a b", "c-d"], { ...process.env, PATH: bin });
    expect(spawnSync(file, args, { ...how, encoding: "utf8" }).stdout.trim()).toBe("[a b] [c-d]");
    const npm = launchable("npm", ["--version"]);
    expect(spawnSync(npm.file, npm.args, { windowsVerbatimArguments: npm.windowsVerbatimArguments ?? false, encoding: "utf8" }).stdout).toMatch(/^\d+\./);
  });

  it("changes nothing on other systems, or for a command it cannot find", () => {
    expect(launchable("codex", ["x"], env, "linux")).toEqual({ file: "codex", args: ["x"] });
    expect(launchable("missing", ["x"], env, "win32")).toEqual({ file: "missing", args: ["x"] });
  });
});
