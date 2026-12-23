import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPermission } from "@fry/core";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHost } from "../src/agents.js";
import { systemControl } from "../src/assistant/system.js";
import { loadConfig } from "../src/config.js";
import { buildProvider } from "../src/models.js";
import { goOffline, goOnline, isHere, isOffline, localProviders, offlineConfig, offlineReport } from "../src/offline.js";

// Offline mode (Phase 16 §3): what would need the internet is not offered, and what tries anyway is stopped.

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  goOnline();
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const folder = () => {
  const d = mkdtempSync(join(tmpdir(), "fry-offline-"));
  dirs.push(d);
  return d;
};
/** Ollama with one model of this computer and one that runs on Ollama's servers. */
const ollama = async () => {
  const s = createServer((q, r) => void r.end(JSON.stringify(q.url === "/api/tags" ? { models: [{ name: "gpt-oss:120b-cloud" }, { name: "qwen3:8b" }] } : {})));
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

describe("offline mode", () => {
  it("knows this computer from others", () => {
    for (const h of ["localhost", "127.0.0.1", "127.9.1.1", "::1", "[::1]", "app.localhost", undefined]) expect(isHere(h), h).toBe(true);
    for (const h of ["example.com", "localhost.example.com", "10.0.0.2", "192.168.1.5", "127.0.0.1.nip.io", "1270.0.0.1"]) expect(isHere(h), h).toBe(false);
  });

  it("refuses every connection to elsewhere, also a secure one, and lets this computer's through", async () => {
    const here = await ollama();
    goOffline();
    expect((await fetch(`${here}/api/tags`)).ok).toBe(true);
    for (const url of ["http://example.com/", "https://example.com/", "https://93.184.216.34/"]) {
      const error = (await fetch(url).catch((e: unknown) => e)) as Error & { cause?: Error };
      expect(String(error.cause?.message ?? error.message), url).toContain("Offline mode");
    }
    expect(offlineReport({ config: {}, speech: false })).toContain("Stopped before anything was sent: example.com (2 times), 93.184.216.34.");
    goOnline();
    expect((await fetch(`${here}/api/tags`)).ok).toBe(true);
  });

  it("has only models that run here", async () => {
    const at = await ollama();
    expect(localProviders({ far: { api: "openai-completions", baseUrl: "https://api.x.ai/v1", models: [{ id: "a" }] }, near: { api: "openai-completions", baseUrl: "http://localhost:1/v1", models: [{ id: "b" }, { id: "c:cloud" }] } })).toEqual({ near: { api: "openai-completions", baseUrl: "http://localhost:1/v1", models: [{ id: "b" }] } });
    goOffline();
    const built = await buildProvider({}, { version: "test", auth: { pool: () => [{ label: "k", key: "k" }] } as never, dataDir: folder(), env: { OLLAMA_HOST: at } });
    expect(built.here).toEqual({ ollama: `${at}/v1` });
    expect(built.resolve("sonnet")).toBeUndefined();
    expect(built.provider.resolveModel("anthropic/claude-sonnet-5-6")).toBeUndefined();
    expect(built.resolve("ollama/qwen3:8b")?.id).toBe("qwen3:8b");
    expect(built.provider.listModels().filter((m) => m.provider !== "demo").map((m) => m.id)).toEqual(["qwen3:8b"]);
  });

  it("takes out of the settings what would leave", () => {
    const far = { model: "sonnet", search: { searxng: "https://searx.example" }, live: { voice: { stt: { provider: "openai" as const }, mode: "wake" as const } }, assistant: { engine: "gemini" as const, names: ["jarvis"] }, updates: { check: true }, permissions: { allow: ["bash(curl *)"] } };
    const linux = offlineConfig(far, "linux");
    expect(linux).toMatchObject({ sandbox: { enabled: true, network: "off" }, assistant: { engine: "local", names: ["jarvis"] }, updates: { check: false }, live: { voice: { mode: "wake" } } });
    expect(linux.search).toBeUndefined();
    expect(linux.live!.voice!.stt).toBeUndefined();
    expect(linux.permissions!.deny).toEqual(["web_fetch", "web_search"]);
    const near = offlineConfig({ search: { searxng: "http://localhost:8080" } }, "linux");
    expect(near.search).toBeDefined();
    expect(near.permissions!.deny).toEqual(["web_fetch"]);
    // No sandbox there: each command is asked about, whatever the mode and the rules say, but not reading.
    const mac = offlineConfig(far, "darwin");
    const may = (command: string) => checkPermission({ tool: "bash", kind: "exec", subject: command, paths: [], root: "/repo" }, "full", mac.permissions!).decision;
    expect([may("curl example.com"), may("npm test"), may("git status")]).toEqual(["ask", "ask", "allow"]);
    const web = (tool: string) => checkPermission({ tool, kind: "fetch" as never, subject: "domain:example.com", paths: [], root: "/repo" }, "full", mac.permissions!).decision;
    expect([web("web_fetch"), web("web_search")]).toEqual(["deny", "deny"]);
  });

  it("is one setting too, starts no agents, and opens no site by voice", async () => {
    const dir = folder();
    writeFileSync(join(dir, "config.json"), JSON.stringify({ offline: true }));
    expect(isOffline()).toBe(false);
    expect(loadConfig(dir).offline).toBe(true);
    expect(isOffline()).toBe(true);
    expect(createAgentHost({}, dir).list()).toEqual([]);
    await expect(systemControl().openUrl("https://www.google.com/search?q=x")).rejects.toThrow("Offline mode: www.google.com was not reached");
  });

  it("says what is used instead, from the command line", async () => {
    const home = folder();
    mkdirSync(join(home, "work"));
    const at = await ollama();
    const main = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    const run = (...args: string[]) =>
      new Promise<string>((resolve) => execFile(process.execPath, [main, ...args], { cwd: join(home, "work"), env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "c"), XDG_DATA_HOME: join(home, "d"), FRY_CONFIG_DIR: join(home, "c"), FRY_DATA_DIR: join(home, "d"), OLLAMA_HOST: at } }, (_e, out, err) => resolve(out + err)));
    const [plain, off, cloud, update] = await Promise.all([run("offline"), run("offline", "--offline"), run("-p", "hi", "--offline", "-m", "sonnet"), run("update", "--offline")]);
    expect(plain).toContain("not in offline mode");
    expect(off).toContain(`ollama/qwen3:8b, at ${at}/v1`);
    expect(cloud).toContain('"sonnet" does not run on this computer');
    expect(update).toContain("needs the internet");
  }, 30_000);
});
