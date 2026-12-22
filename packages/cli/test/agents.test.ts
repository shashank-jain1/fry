import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentsCommand, createAgentHost, withClaudeTools } from "../src/agents.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "fry-cli-agents-"));
}

describe("fry agents", () => {
  it("lists ready and installable agents with install hints, without running anything", async () => {
    const bin = tmp();
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\necho should-not-run >&2; exit 1\n");
    chmodSync(join(bin, "opencode"), 0o755);
    const lines: string[] = [];
    const code = await agentsCommand([], { config: { agents: { mine: { command: "my-agent" } } }, dataDir: tmp(), env: { PATH: bin }, print: (l) => lines.push(l) });
    expect(code).toBe(0);
    const out = lines.join("\n");
    expect(out).toMatch(/Ready\n {2}✓ opencode\s+opencode {2}opencode acp {2}agent\/opencode/);
    expect(out).toContain("fry agents install claude  (or /agents in the app)");
    expect(out).toMatch(/mine\s+mine\s+Check the command in your config/);
    expect(out).toContain("ACP registry not downloaded");
    expect(out).toContain("outside Fry's sandbox");
  });

  it("downloads the registry with --refresh and hides registry-only agents unless --all", async () => {
    const data = tmp();
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ version: "1", agents: [{ id: "far-agent", name: "Far Agent", distribution: { npx: { package: "@far/agent" } } }] }))) as unknown as typeof fetch;
    const lines: string[] = [];
    expect(await agentsCommand(["--refresh"], { config: {}, dataDir: data, env: { PATH: "" }, print: (l) => lines.push(l), fetch: fetchImpl })).toBe(0);
    expect(lines.join("\n")).toContain("Downloaded the ACP registry (1 agents)");
    expect(lines.join("\n")).not.toContain("far-agent");
    expect(lines.join("\n")).toContain("1 more not installed; --all lists them.");
    const all: string[] = [];
    await agentsCommand(["--all"], { config: {}, dataDir: data, env: { PATH: "" }, print: (l) => all.push(l) });
    expect(all.join("\n")).toMatch(/far-agent\s+Far Agent\s+npm i -g @far\/agent/);
    expect(await agentsCommand(["--bogus"], { config: {}, dataDir: data, print: () => {} })).toBe(2);
  });

  it("builds a host that knows config agents", () => {
    const host = createAgentHost({ agents: { mine: { command: "my-agent", args: ["--acp"] } } }, tmp(), { env: { PATH: "" } });
    expect(host.get("mine")).toMatchObject({ command: "my-agent", args: ["--acp"], source: "config", status: "installable" });
    expect(host.list().some((a) => a.id === "claude")).toBe(true);
  });
});

describe("claude.tools", () => {
  const claude = { id: "claude", name: "Claude", command: "claude", args: [] as string[], harness: "fry" as const, protocol: "claude-code" as const, source: "known" as const, status: "ready" as const };
  const other = { id: "opencode", name: "opencode", command: "opencode", args: ["acp"], source: "known" as const, status: "ready" as const };
  it("uses Fry's prompt and tools by default, and Claude Code's own when asked", () => {
    expect(withClaudeTools([claude, other], undefined)).toEqual([claude, other]);
    expect(withClaudeTools([claude], "fry")).toEqual([claude]);
    const lean = withClaudeTools([claude], "lean")[0]!;
    expect(lean.harness).toBeUndefined();
    expect(lean.args).toEqual(["--tools", "Read,Edit,Write,Bash,Glob,Grep,TodoWrite,WebFetch,WebSearch"]);
    expect(withClaudeTools([claude], "full")[0]).toMatchObject({ name: "Claude Code", args: [] });
    expect(withClaudeTools([claude], ["Read", "Bash"])[0]?.args).toEqual(["--tools", "Read,Bash"]);
    expect(withClaudeTools([other], "full")[0]).toEqual(other);
  });
});

describe("fry agents install and login", () => {
  it("prints the command, then runs it with the terminal", async () => {
    const ran: string[][] = [];
    const lines: string[] = [];
    const ctx = {
      config: {},
      dataDir: mkdtempSync(join(tmpdir(), "fry-agents-")),
      print: (l: string) => void lines.push(l),
      run: async (command: string[]) => {
        ran.push(command);
        return 0;
      },
      installPlan: (packages: string[]) => ({ command: ["npm", "install", "-g", "--prefix", "/home/u/.local", ...packages], notes: ["npm's global folder needs admin rights."] }),
    };
    expect(await agentsCommand(["install", "copilot"], ctx)).toBe(0);
    expect(await agentsCommand(["login", "copilot"], ctx)).toBe(0);
    expect(ran).toEqual([
      ["npm", "install", "-g", "--prefix", "/home/u/.local", "@github/copilot"],
      ["copilot", "login"],
    ]);
    const out = lines.join("\n");
    expect(out).toContain("$ npm install -g --prefix /home/u/.local @github/copilot");
    expect(out).toContain("Next: fry agents login copilot");
    expect(out).toContain("$ copilot login");
    expect(await agentsCommand(["install", "nope"], ctx)).toBe(2);
    expect(await agentsCommand(["install", "hermes"], ctx)).toBe(1);
  });
});
