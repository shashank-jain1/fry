import { describe, expect, it } from "vitest";
import { type AnyTool, checkPermission, EventLog, Session, type SessionEvent } from "../src/index.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

// Phase 8 §10–11: images in tool results, and review gates.

const PNG = "iVBORw0KGgo=";

/** A tool that returns a picture, like live_look with pixels. */
const camera: AnyTool = {
  name: "camera",
  description: "Take a picture.",
  parameters: { type: "object", properties: { n: { type: "number" } } },
  kind: "read",
  describe: (args: { n?: number }) => ({ subject: String(args.n ?? 0), paths: [], title: `picture ${args.n ?? 0}` }),
  execute: async (args: { n?: number }) => ({ content: `picture ${args.n ?? 0}`, images: [{ data: `${PNG}${args.n ?? 0}`, mimeType: "image/png", width: 1280, height: 800 }] }),
};

/** A tool whose calls cannot be taken back, like pressing "Send". */
const sender: AnyTool = {
  name: "sender",
  description: "Press a button.",
  parameters: { type: "object", properties: { button: { type: "string" } } },
  kind: "exec",
  describe: (args: { button: string }) => ({ subject: args.button, paths: [], title: `Press "${args.button}"`, ...(args.button === "Send" ? { gate: "it sends a message" } : {}) }),
  execute: async (args: { button: string }) => ({ content: `pressed ${args.button}` }),
};

function setup(tools: AnyTool[], mode: "ask" | "auto" | "full" = "ask") {
  const provider = new ScriptedProvider();
  const log = new EventLog(":memory:");
  const session = Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools, mode });
  const seen: SessionEvent[] = [];
  session.subscribe((e) => seen.push(e));
  return { provider, session, log, seen };
}

describe("images in tool results", () => {
  it("sends a picture with the next request, never logs it, and keeps only the latest three", async () => {
    const { provider, session } = setup([camera], "full");
    provider.queue({ calls: [{ name: "camera", args: { n: 1 } }] }, { text: "I see it." });
    await session.prompt("look");
    const tool = provider.requests[1]!.messages.find((m) => m.role === "tool");
    expect(tool).toMatchObject({ role: "tool", images: [{ data: `${PNG}1`, mimeType: "image/png" }] });
    expect(tool?.role === "tool" && tool.content).toContain("[screen image 1280×800 sent to the model; not kept]");

    const logged = JSON.stringify(session.events());
    expect(logged).not.toContain(`${PNG}1`);
    expect(logged).toContain("not kept");

    provider.queue({ calls: [2, 3, 4].map((n) => ({ name: "camera", args: { n } })) }, { text: "Many." });
    await session.prompt("more");
    const tools = provider.requests.at(-1)!.messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => (m.role === "tool" ? (m.images?.[0]?.data ?? null) : null))).toEqual([null, `${PNG}2`, `${PNG}3`, `${PNG}4`]);
  });
});

describe("review gates", () => {
  it("asks in every mode and is never left to the guardian", () => {
    const input = { tool: "live_act", kind: "exec" as const, subject: "Send", paths: [], root: "/repo", gate: "it sends a message" };
    for (const mode of ["ask", "auto-edit", "auto", "full"] as const) {
      const verdict = checkPermission(input, mode, { allow: ["live_act"] });
      expect(verdict).toMatchObject({ decision: "ask", reason: "it sends a message" });
      expect(verdict.reviewable).toBeUndefined();
    }
    expect(checkPermission(input, "plan", {}).decision).toBe("deny");
    expect(checkPermission(input, "full", { deny: ["live_act"] }).decision).toBe("deny");
  });

  it("asks in full mode, and an allow for the session covers only that one action", async () => {
    const { provider, session, seen } = setup([sender], "full");
    const asked: string[] = [];
    session.subscribe((e) => {
      if (e.type === "permission.requested") {
        asked.push(e.request.title);
        expect(e.request.gate).toBe("it sends a message");
        session.respond(e.request.callId, { decision: "allow-session" });
      }
    });
    provider.queue({ calls: [{ name: "sender", args: { button: "Save" } }, { name: "sender", args: { button: "Send" } }] }, { calls: [{ name: "sender", args: { button: "Send" } }] }, { text: "Sent twice." });
    await session.prompt("save and send twice");
    expect(asked).toEqual(['Press "Send"', 'Press "Send"']);
    const results = seen.filter((e) => e.type === "tool.result").map((e) => (e.type === "tool.result" ? e.content : ""));
    expect(results).toEqual(["pressed Save", "pressed Send", "pressed Send"]);
  });
});

describe("tools attached while a session runs (Phase 8: /live)", () => {
  it("adds tools and a prompt section for the next request, and removes them", async () => {
    const provider = new ScriptedProvider();
    const log = new EventLog(":memory:");
    const session = Session.create({ log, provider, model: TEST_MODEL, cwd: "/repo", version: "test", snapshot: () => ({ cwd: "/repo" }), instructions: false, tools: [] });
    const probe: AnyTool = { name: "probe", description: "p", parameters: { type: "object", properties: {} }, kind: "read", describe: () => ({ subject: "p", paths: [], title: "Probe" }), execute: async () => ({ content: "probed" }) };
    session.attachTools("live", [probe], "# Live\n\nDrive the screen.");
    expect(() => session.attachTools("other", [probe])).toThrow(/already has a tool called probe/);
    provider.queue({ calls: [{ name: "probe", args: {} }] }, { text: "ok" });
    await session.prompt("go");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(["probe"]);
    expect(provider.requests[0]?.system).toContain("# Live\n\nDrive the screen.");
    session.detachTools("live");
    provider.queue({ text: "done" });
    await session.prompt("again");
    expect(provider.requests.at(-1)?.tools ?? []).toEqual([]);
    expect(provider.requests.at(-1)?.system).not.toContain("# Live");
    session.close();
    log.close();
  });
});
