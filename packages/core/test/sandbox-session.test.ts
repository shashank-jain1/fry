import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EventLog, type PermissionMode, Redactor, type SandboxConfig, Session, sandboxAvailable, type SessionEvent, type StreamRequest } from "../src/index.js";
import { SimProvider, type SimReply } from "./sim-provider.js";

// Paths under /tmp are hidden inside the sandbox, so a fixture there would pass for the wrong reason.
const root = mkdtempSync(join(existsSync("/var/tmp") ? "/var/tmp" : tmpdir(), "fry-sbs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const available = (await sandboxAvailable({ network: "allowlist" })).ok;
const hasCurl = (() => {
  try {
    execFileSync("curl", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function run(command: string, opts: { mode: PermissionMode; sandbox?: SandboxConfig; unsandboxed?: boolean }) {
  const cwd = mkdtempSync(join(root, "ws-"));
  mkdirSync(join(cwd, "sub"));
  const outside = mkdtempSync(join(root, "out-"));
  const reply = (req: StreamRequest): SimReply => {
    if (req.messages.at(-1)?.role === "tool") return { text: "done" };
    return { calls: [{ name: "bash", args: { command: command.replaceAll("$OUT", outside), ...(opts.unsandboxed ? { unsandboxed: true } : {}) } }] };
  };
  const session = Session.create({
    log: new EventLog(":memory:"),
    provider: new SimProvider(reply),
    model: new SimProvider(reply).listModels()[0]!,
    cwd,
    version: "test",
    instructions: false,
    redactor: new Redactor({}),
    spillRoot: join(cwd, ".spill"),
    jobPollMs: 0,
    mode: opts.mode,
    sandbox: opts.sandbox ?? { network: "off" },
  });
  const seen: SessionEvent[] = [];
  session.subscribe((e) => {
    seen.push(e);
    if (e.type === "permission.requested") session.respond(e.request.callId, { decision: "deny" });
  });
  const result = () => {
    const r = session.events().find((e) => e.type === "tool.result");
    return r?.type === "tool.result" ? r : undefined;
  };
  return { cwd, outside, session, seen, result };
}

describe.skipIf(!available)("bash in the sandbox", () => {
  it("writes inside the workspace, cannot write outside, and keeps cd; auto-edit does not ask", async () => {
    const t = run("echo hi > in.txt; echo x > $OUT/out.txt; cd sub", { mode: "auto-edit" });
    await t.session.prompt("go");
    expect(t.seen.some((e) => e.type === "permission.requested")).toBe(false);
    expect(readFileSync(join(t.cwd, "in.txt"), "utf8")).toBe("hi\n");
    expect(existsSync(join(t.outside, "out.txt"))).toBe(false);
    expect(t.result()?.content).toMatch(/Read-only file system|Permission denied|No such file/);
    expect(t.result()?.content).toContain(`Working directory is now ${join(t.cwd, "sub")}`);
    t.session.close();
  });

  it("gives package managers a writable cache", async () => {
    const t = run('mkdir -p "$npm_config_cache" && touch "$npm_config_cache/probe" && echo cache-ok; echo "${ANTHROPIC_API_KEY:-no key}"', { mode: "auto-edit" });
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      await t.session.prompt("go");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    expect(t.result()?.content).toContain("cache-ok");
    expect(t.result()?.content).toContain("no key");
    t.session.close();
  });

  it("asks before leaving the sandbox, even in auto-edit", async () => {
    const t = run("echo x > $OUT/out.txt", { mode: "auto-edit", unsandboxed: true });
    await t.session.prompt("go");
    const asked = t.seen.find((e) => e.type === "permission.requested");
    expect(asked?.type === "permission.requested" && asked.request.title).toMatch(/outside the sandbox/);
    expect(existsSync(join(t.outside, "out.txt"))).toBe(false);
    t.session.close();
  });

  it("does not sandbox in full mode", async () => {
    const t = run("echo x > $OUT/out.txt", { mode: "full" });
    await t.session.prompt("go");
    expect(readFileSync(join(t.outside, "out.txt"), "utf8")).toBe("x\n");
    t.session.close();
  });

  it.skipIf(!hasCurl)("reports hosts the proxy blocked", async () => {
    const t = run("curl -sS -o /dev/null --max-time 10 https://example.com/ || true", { mode: "auto-edit", sandbox: { network: "allowlist" } });
    await t.session.prompt("go");
    expect(t.result()?.content).toMatch(/sandbox blocked network access: example\.com is not on the allowlist/);
    t.session.close();
  }, 20_000);
});
