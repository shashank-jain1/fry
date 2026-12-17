#!/usr/bin/env node
// Build Fry's VS Code extension as a .vsix (Phase 7 §11), without vsce: a .vsix is a zip with
// a manifest, a content-types file and the extension under extension/. Needs `zip`.
//
//   node scripts/package-vscode.mjs [--out dist-release] [--skip-build]
//
// Install it with `code --install-extension dist-release/fry-vscode-<version>.vsix`.
// Publishing to the Marketplace is left to whoever owns the publisher name.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { out: { type: "string" }, "skip-build": { type: "boolean" } } });
const root = resolve(import.meta.dirname, "..");
const pkgDir = join(root, "packages/vscode");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const out = resolve(values.out ?? join(root, "dist-release"));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, stdio: "inherit", ...opts });

if (!values["skip-build"]) run("pnpm", ["build"]);
const stage = join(out, "vsix-stage");
const ext = join(stage, "extension");
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
// Production dependencies only (the ACP SDK), resolved into the folder.
run("pnpm", ["--filter", pkg.name, "--config.node-linker=hoisted", "deploy", "--prod", ext]);
for (const f of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".gitignore", "tsconfig.json", "tsconfig.webview.json"]) rmSync(join(ext, f), { force: true });
for (const d of ["src", "test", "build", "node_modules/.pnpm"]) rmSync(join(ext, d), { recursive: true, force: true });
for (const f of ["node_modules/.modules.yaml", "node_modules/.pnpm-workspace-state-v1.json"]) rmSync(join(ext, f), { force: true });
copyFileSync(join(root, "LICENSE"), join(ext, "LICENSE.txt"));
// The installed manifest needs no build-time fields.
const manifest = JSON.parse(readFileSync(join(ext, "package.json"), "utf8"));
delete manifest.devDependencies;
delete manifest.private;
writeFileSync(join(ext, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
writeFileSync(
  join(stage, "extension.vsixmanifest"),
  `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}" />
    <DisplayName>${esc(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description)}</Description>
    <Tags></Tags>
    <Categories>${esc(pkg.categories.join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
    </Properties>
    <License>extension/LICENSE.txt</License>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
  </Assets>
</PackageManifest>
`,
);

// Every file extension in the package needs a content type.
const types = new Set([".vsixmanifest", ".json"]);
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (extname(name)) types.add(extname(name).toLowerCase());
  }
};
walk(ext);
const mime = { ".json": "application/json", ".js": "application/javascript", ".cjs": "application/javascript", ".mjs": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".md": "text/markdown", ".txt": "text/plain", ".vsixmanifest": "text/xml" };
writeFileSync(
  join(stage, "[Content_Types].xml"),
  `<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${[...types]
    .sort()
    .map((t) => `<Default Extension="${esc(t)}" ContentType="${esc(mime[t] ?? "application/octet-stream")}"/>`)
    .join("")}</Types>\n`,
);

mkdirSync(out, { recursive: true });
const vsix = join(out, `${pkg.name}-${pkg.version}.vsix`);
rmSync(vsix, { force: true });
// -X: no extra file attributes; links are followed so pnpm's store links become files.
run("zip", ["-q", "-r", "-X", vsix, "extension.vsixmanifest", "[Content_Types].xml", "extension"], { cwd: stage });
rmSync(stage, { recursive: true, force: true });
console.log(`\nWrote ${vsix} (${Math.round(statSync(vsix).size / 1024)} KB).`);
