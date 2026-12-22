#!/usr/bin/env node
// Build a release tarball (Phase 6 §7): a self-contained folder with every dependency,
// the workspace packages included, that needs only Node 24.11+.
//
//   node scripts/package.mjs [--out dist-release] [--skip-build] [--mac-helper <file>]
//
// --mac-helper is Fry Live's macOS driver, built on a Mac (Phase 9 §2): the release workflow
// passes it. Without it the tarball works everywhere, and a Mac compiles the driver on first use.
//
// Writes fry-<version>.tar.gz, fry.tar.gz (same bytes, for .../releases/latest/download/fry.tar.gz)
// and SHA256SUMS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, "skip-build": { type: "boolean" }, "mac-helper": { type: "string" } } });
const root = resolve(import.meta.dirname, "..");
const out = resolve(values.out ?? join(root, "dist-release"));
const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
const coreVersion = /FRY_VERSION = "([^"]+)"/.exec(readFileSync(join(root, "packages/core/src/index.ts"), "utf8"))?.[1];
if (coreVersion !== version) {
  console.error(`Version mismatch: packages/cli/package.json says ${version}, FRY_VERSION says ${coreVersion}.`);
  process.exit(1);
}
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });

if (!values["skip-build"]) run("pnpm", ["build"]);
const name = `fry-${version}`;
const stage = join(out, name);
rmSync(stage, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
// One tarball for every system: ripgrep comes as a program for each.
run("pnpm", ["--filter", "fry-agent", "deploy", "--prod", "--os=linux", "--os=darwin", "--cpu=x64", "--cpu=arm64", stage]);
const ripgreps = readdirSync(join(stage, "node_modules/.pnpm")).filter((d) => /^@vscode\+ripgrep-(linux|darwin)-(x64|arm64)@/.test(d));
if (ripgreps.length !== 4) throw new Error(`The release needs ripgrep for four systems, and has ${ripgreps.length}: ${ripgreps.join(", ")}`);
for (const f of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) rmSync(join(stage, f), { force: true });
const live = join(realpathSync(join(stage, "node_modules/@fry/live")), "macos");
if (values["mac-helper"]) {
  const file = resolve(values["mac-helper"]);
  // A universal Mach-O file starts with these four bytes: anything else is a wrong path.
  if (readFileSync(file).readUInt32BE(0) !== 0xcafebabe) throw new Error(`${file} is not a universal macOS program.`);
  mkdirSync(join(live, "bin"), { recursive: true });
  copyFileSync(file, join(live, "bin/fry-live-helper"));
  chmodSync(join(live, "bin/fry-live-helper"), 0o755);
} else console.warn("Without --mac-helper, Macs compile Fry Live's driver on first use (Apple's command line tools).");
copyFileSync(join(root, "LICENSE"), join(stage, "LICENSE"));
copyFileSync(join(root, "THIRD_PARTY_NOTICES.md"), join(stage, "THIRD_PARTY_NOTICES.md"));
writeFileSync(join(stage, "RELEASE.json"), `${JSON.stringify({ name: "fry", version, node: ">=24.11", builtAt: new Date().toISOString() }, null, 2)}\n`);

const tarball = join(out, `${name}.tar.gz`);
run("tar", ["-czf", tarball, "-C", out, name]);
copyFileSync(tarball, join(out, "fry.tar.gz"));
const sum = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
writeFileSync(join(out, "SHA256SUMS"), `${sum(tarball)}  ${name}.tar.gz\n${sum(join(out, "fry.tar.gz"))}  fry.tar.gz\n`);
rmSync(stage, { recursive: true, force: true });
console.log(`\nWrote ${tarball}, fry.tar.gz and SHA256SUMS in ${out}.`);
