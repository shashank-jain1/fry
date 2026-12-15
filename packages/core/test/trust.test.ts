import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrustStore } from "../src/trust.js";

let base: string;
let config: string;
let project: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "fry-trust-")));
  config = join(base, "config", "fry");
  project = join(base, "code", "project");
  mkdirSync(join(project, "packages", "core"), { recursive: true });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("TrustStore", () => {
  it("trusts nothing to begin with", () => {
    const store = new TrustStore(config);
    expect(store.file).toBe(join(config, "trusted.json"));
    expect(store.list()).toEqual([]);
    expect(store.isTrusted(project)).toBe(false);
    expect(store.isTrusted("/")).toBe(false);
  });

  it("covers a trusted folder and everything below it, nothing beside or above", () => {
    const store = new TrustStore(config);
    store.trust(project);
    expect(store.list()).toEqual([project]);
    expect(store.isTrusted(project)).toBe(true);
    expect(store.isTrusted(`${project}/`)).toBe(true);
    expect(store.isTrusted(join(project, "packages", "core"))).toBe(true);
    expect(store.isTrusted(join(project, "not", "there", "yet"))).toBe(true);
    expect(store.isTrusted(join(base, "code"))).toBe(false);
    expect(store.isTrusted(`${project}-evil`)).toBe(false);
    expect(store.isTrusted(join(base, "code", "other"))).toBe(false);
  });

  it("writes a private file, whole, and keeps it between instances", () => {
    const store = new TrustStore(config);
    store.trust(project);
    store.trust(project);
    store.trust(join(base, "code", "another"));
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(store.file, "utf8"))).toEqual({ paths: [join(base, "code", "another"), project] });
    expect(readdirSync(config)).toEqual(["trusted.json"]);
    expect(new TrustStore(config).isTrusted(project)).toBe(true);
  });

  it("forgets a folder on untrust, unless a parent still covers it", () => {
    const store = new TrustStore(config);
    store.trust(project);
    expect(store.untrust(join(project, "packages"))).toBe(false);
    expect(store.isTrusted(join(project, "packages"))).toBe(true);
    expect(store.untrust(project)).toBe(true);
    expect(store.isTrusted(project)).toBe(false);
    expect(store.list()).toEqual([]);
    expect(store.untrust(project)).toBe(false);
  });

  it("follows symlinks, so a link into an untrusted folder is not trusted", () => {
    const store = new TrustStore(config);
    const elsewhere = join(base, "downloads", "repo");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(project, "vendor"));
    symlinkSync(project, join(base, "shortcut"));
    store.trust(join(base, "shortcut"));
    expect(store.list()).toEqual([project]);
    expect(store.isTrusted(join(base, "shortcut", "packages"))).toBe(true);
    expect(store.isTrusted(join(project, "vendor"))).toBe(false);
    expect(store.isTrusted(elsewhere)).toBe(false);
  });

  it("resolves relative paths against the working directory", () => {
    const store = new TrustStore(config);
    store.trust(".");
    expect(store.list()).toEqual([realpathSync(process.cwd())]);
    expect(store.isTrusted("packages")).toBe(true);
  });

  it("treats a damaged file as trusting nothing, and can write over it", () => {
    const store = new TrustStore(config);
    mkdirSync(config, { recursive: true });
    for (const content of ["{not json", "null", '{"paths":"/"}', '{"paths":[42,"relative/path"]}']) {
      writeFileSync(store.file, content);
      expect(store.list()).toEqual([]);
      expect(store.isTrusted(project)).toBe(false);
    }
    store.trust(project);
    expect(store.isTrusted(project)).toBe(true);
  });
});
