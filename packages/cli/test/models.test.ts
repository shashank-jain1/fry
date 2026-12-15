import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authCommand } from "../src/auth-command.js";
import { AuthStore, lastFour } from "../src/auth.js";
import { withProjectSettings } from "../src/config.js";
import { buildProvider, modelsCommand } from "../src/models.js";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));
const noOllama = (async () => {
  throw new TypeError("fetch failed");
}) as typeof fetch;

afterEach(() => {
  delete process.env.FRY_TEST_WORK_KEY;
});

describe("auth store pools", () => {
  it("reads the old one-key file and keeps writing a copy an older Fry understands", () => {
    const dir = temp("fry-auth-");
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ keys: { anthropic: "sk-ant-old-1111" } }));
    const auth = new AuthStore(dir);
    expect(auth.pool("anthropic")).toEqual([{ label: "default", key: "sk-ant-old-1111" }]);
    expect(auth.add("anthropic", "sk-ant-new-2222", "work")).toBe("work");
    expect(auth.add("anthropic", "sk-ant-new-3333")).toBe("key3");
    expect(auth.pool("anthropic").map((k) => k.label)).toEqual(["default", "work", "key3"]);
    expect(auth.get("anthropic")).toBe("sk-ant-old-1111");
    expect(auth.values().sort()).toEqual(["sk-ant-new-2222", "sk-ant-new-3333", "sk-ant-old-1111"]);
    const file = JSON.parse(readFileSync(auth.path, "utf8"));
    expect(file.keys).toEqual({ anthropic: "sk-ant-old-1111" });
    expect(statSync(auth.path).mode & 0o777).toBe(0o600);
    expect(() => auth.add("anthropic", "sk-ant-new-2222")).toThrow(/already saved/);
    expect(() => auth.add("anthropic", "sk-other", "work")).toThrow(/already has a key labelled/);
    expect(auth.remove("anthropic", "work")).toBe(true);
    expect(auth.pool("anthropic").map((k) => k.label)).toEqual(["default", "key3"]);
    auth.set("anthropic", "sk-ant-replaced-4444");
    expect(auth.pool("anthropic").map((k) => k.key)).toEqual(["sk-ant-replaced-4444", "sk-ant-new-3333"]);
    expect(auth.remove("anthropic")).toBe(true);
    expect(auth.providers()).toEqual([]);
  });

  it("shows labels and the last four characters only", async () => {
    const dir = temp("fry-auth-");
    const auth = new AuthStore(dir);
    const { pi } = await buildProvider({ providers: { "work-proxy": { api: "openai-completions", baseUrl: "http://proxy.test/v1", apiKeyEnv: "FRY_TEST_WORK_KEY", models: [{ id: "m" }] } } }, {
      version: "t",
      auth,
      dataDir: dir,
      ollama: false,
    });
    const lines: string[] = [];
    const errors: string[] = [];
    const ctx = { auth, pi, print: (l: string) => void lines.push(l), fail: (m: string) => void errors.push(m), env: {} as NodeJS.ProcessEnv };
    let secret = "sk-secret-value-abcd";
    const io = { ...ctx, readSecret: async () => secret };
    expect(await authCommand(["add", "work-proxy", "--label", "work"], io)).toBe(0);
    secret = "sk-secret-value-wxyz";
    expect(await authCommand(["add", "work-proxy"], io, { label: "personal" })).toBe(0);
    expect(lines.at(-1)).toContain("work-proxy has 2 keys");
    expect(await authCommand(["add", "nope"], io)).toBe(1);
    expect(errors.at(-1)).toContain('Unknown provider "nope"');
    lines.length = 0;
    expect(await authCommand(["list"], io)).toBe(0);
    const row = lines.find((l) => l.includes("work-proxy"))!;
    expect(row).toContain("work …abcd");
    expect(row).toContain("personal …wxyz");
    expect(lines.join("\n")).not.toContain("sk-secret");
    expect(lastFour("short")).toBe("••••");
    expect(await authCommand(["remove", "work-proxy", "--label=work"], io)).toBe(0);
    expect(auth.pool("work-proxy").map((k) => k.label)).toEqual(["personal"]);
  });
});

describe("project roles", () => {
  it("merge over the user's without trust, except agent backends", () => {
    const dir = temp("fry-roles-");
    mkdirSync(join(dir, ".fry"));
    writeFileSync(join(dir, ".fry", "settings.json"), JSON.stringify({ roles: { reviewer: "gemini", planner: "agent/opencode" } }));
    const untrusted = withProjectSettings({ roles: { planner: "opus", summariser: "haiku" } }, dir);
    expect(untrusted.config.roles).toEqual({ planner: "opus", summariser: "haiku", reviewer: "gemini" });
    expect(untrusted.ignored).toEqual(["role planner → agent/opencode"]);
    const trusted = withProjectSettings({ roles: { planner: "opus" } }, dir, true);
    expect(trusted.config.roles).toEqual({ planner: "agent/opencode", reviewer: "gemini" });
  });
});

describe("buildProvider", () => {
  it("wires custom providers, roles, aliases, fallback chains and Ollama", async () => {
    const dir = temp("fry-build-");
    const ollama = (async (url: unknown) =>
      String(url).endsWith("/api/tags") ? Response.json({ models: [{ name: "qwen3:8b" }] }) : new Response("", { status: 404 })) as typeof fetch;
    const built = await buildProvider(
      {
        providers: { "work-proxy": { api: "openai-completions", baseUrl: "http://proxy.test/v1", models: [{ id: "qwen3-coder" }] }, broken: { api: "grpc" } as never },
        roles: { summariser: "haiku", reviewer: "fast", oracle: "no-such-model" },
        aliases: { fast: "work-proxy/qwen3-coder" },
        fallback: { sonnet: ["gemini", "ollama/qwen3:8b"], "*": ["haiku"] },
      },
      { version: "t", auth: new AuthStore(dir), dataDir: dir, fetch: ollama, env: {} },
    );
    expect(built.resolve("fast")?.provider).toBe("work-proxy");
    expect(built.provider.resolveModel("role:reviewer")?.id).toBe("qwen3-coder");
    expect(built.roles.summariser?.id).toBe("claude-haiku-5-5");
    expect(built.roles.oracle).toBeUndefined();
    expect(built.notices.some((n) => n.includes('"broken"'))).toBe(true);
    expect(built.notices.some((n) => n.includes("oracle"))).toBe(true);
    expect(built.provider.chainFor(built.resolve("sonnet")!).map((m) => `${m.provider}/${m.id}`)).toEqual(["google/gemini-3.8-flash", "ollama/qwen3:8b"]);
    expect(await built.pi.isConfigured(built.resolve("ollama/qwen3:8b")!)).toBe(true);
  });
});

describe("fry models", () => {
  it("groups models by provider, marks credentials, and counts providers without keys", async () => {
    const dir = temp("fry-models-");
    process.env.FRY_TEST_WORK_KEY = "sk-work-1234";
    const config = {
      providers: { "work-proxy": { api: "openai-completions" as const, baseUrl: "http://proxy.test/v1", apiKeyEnv: "FRY_TEST_WORK_KEY", models: [{ id: "qwen3-coder", contextWindow: 128_000 }] } },
      aliases: { fast: "work-proxy/qwen3-coder" },
      roles: { reviewer: "fast" },
    };
    const built = await buildProvider(config, { version: "t", auth: new AuthStore(dir), dataDir: dir, fetch: noOllama, env: {} });
    const lines: string[] = [];
    await modelsCommand({}, { pi: built.pi, dataDir: dir, config, resolve: built.resolve, print: (l) => void lines.push(l) });
    const out = lines.join("\n");
    expect(out).toContain("✓ fast");
    expect(out).toMatch(/reviewer\s+fast → work-proxy\/qwen3-coder/);
    expect(out).toMatch(/^work-proxy {2}✓ from FRY_TEST_WORK_KEY {2}1 model$/m);
    expect(out).toMatch(/qwen3-coder\s+128k ctx {2}no price known/);
    expect(out).toMatch(/^demo {2}✓ offline {2}1 model$/m);
    expect(out).toMatch(/\d+ more providers have no key: .*groq/);
    expect(out).not.toContain("claude-sonnet-5-5  ");

    lines.length = 0;
    await modelsCommand({ all: true }, { pi: built.pi, dataDir: dir, config, resolve: built.resolve, print: (l) => void lines.push(l) });
    const all = lines.join("\n");
    expect(all).toMatch(/Anthropic anthropic {2}· no key/);
    expect(all).toContain("claude-sonnet-5-5");
  });

  it("--refresh pulls models.dev through the given fetch and lists the new providers", async () => {
    const dir = temp("fry-models-");
    const built = await buildProvider({}, { version: "t", auth: new AuthStore(dir), dataDir: dir, ollama: false });
    const fetch = (async () =>
      Response.json({
        "acme-ai": { id: "acme-ai", name: "Acme AI", npm: "@ai-sdk/openai-compatible", api: "https://api.acme.test/v1", env: ["ACME_API_KEY"], models: { coder: { id: "coder", tool_call: true } } },
      })) as typeof globalThis.fetch;
    const lines: string[] = [];
    expect(await modelsCommand({ refresh: true, all: true }, { pi: built.pi, dataDir: dir, print: (l) => void lines.push(l), fetch })).toBe(0);
    expect(lines[0]).toContain("Fetched 1 providers (1 models)");
    expect(lines.join("\n")).toMatch(/Acme AI acme-ai {2}· no key/);
    expect(lines.at(-1)).toContain("models.dev catalog from");
    const failing = (async () => new Response("", { status: 500 })) as typeof globalThis.fetch;
    expect(await modelsCommand({ refresh: true }, { pi: built.pi, dataDir: dir, print: (l) => void lines.push(l), fetch: failing })).toBe(1);
  });
});
