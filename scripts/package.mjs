#!/usr/bin/env node
// Build a release tarball (Phase 6 §7): a self-contained folder with every dependency,
// the workspace packages included, that needs only Node 24.11+.
//
//   node scripts/package.mjs [--out dist-release] [--skip-build]
//
// Writes fry-<version>.tar.gz, fry.tar.gz (same bytes, for .../releases/latest/download/fry.tar.gz)
// and SHA256SUMS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, "skip-build": { type: "boolean" } } });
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
run("pnpm", ["--filter", "fry-agent", "deploy", "--prod", stage]);
for (const f of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) rmSync(join(stage, f), { force: true });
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
