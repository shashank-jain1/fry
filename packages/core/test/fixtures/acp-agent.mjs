// A scripted ACP agent for tests, built with the SDK's agent side.
//
// Run as a process: `node acp-agent.mjs` with FRY_ACP_SCRIPT set to a JSON script file.
// In-process: `fixtureAgent(script)` returns an AgentApp for `client.connect(agentApp)`.
//
// Script: {
//   auth?: true            session/new and session/load fail with "authentication required"
//   loadSession?: true     advertise session/load (any id loads; history is replayed first)
//   embeddedContext?: true advertise resource blocks in prompts
//   turns: [{ steps: Step[], stopReason?: string }]   one per prompt; the last repeats
// }
// Step: { text } | { thought } | { tool: {id,title,kind,status?,content?,locations?} }
//     | { toolUpdate: {id,status?,title?,content?} } | { permission: {id,title,kind,rawInput?,locations?,content?} }
//     | { write: {path,content} } | { read: {path,line?,limit?} } | { plan: [{content,status,priority?}] }
//     | { usage: {cost} } | { wait: ms } | { crash: code } | { fail: message } | { echo: true }
// Content items: { text } | { diff: {path, oldText?, newText} }.
// Permission, read and write steps report what happened as message text, so tests can see it.
import { Readable, Writable } from "node:stream";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { agent, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";

const OPTIONS = [
  { optionId: "allow-once", name: "Allow", kind: "allow_once" },
  { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject-once", name: "Reject", kind: "reject_once" },
];

function toolContent(items) {
  return (items ?? []).map((c) =>
    c.diff ? { type: "diff", path: c.diff.path, ...(c.diff.oldText !== undefined ? { oldText: c.diff.oldText } : {}), newText: c.diff.newText } : { type: "content", content: { type: "text", text: c.text ?? "" } },
  );
}

export function fixtureAgent(script) {
  const prompts = new Map();
  const cancelled = new Set();
  let counter = 0;

  const say = (client, sessionId, text) => client.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });

  return agent({ name: "fixture" })
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { loadSession: script.loadSession === true, promptCapabilities: { embeddedContext: script.embeddedContext === true } },
      authMethods: script.auth ? [{ id: "login", name: "Log in", description: "Run the agent's login" }] : [],
      agentInfo: { name: "fixture", version: "1.0.0" },
    }))
    .onRequest("session/new", () => {
      if (script.auth) throw RequestError.authRequired();
      const sessionId = `fixture-${process.pid}-${++counter}`;
      prompts.set(sessionId, 0);
      return { sessionId };
    })
    .onRequest("session/load", async ({ params, client }) => {
      if (script.auth) throw RequestError.authRequired();
      if (!script.loadSession) throw RequestError.methodNotFound("session/load");
      // The protocol replays the history; the client must not treat it as news.
      await say(client, params.sessionId, "(history replayed)");
      prompts.set(params.sessionId, 0);
      return {};
    })
    .onNotification("session/cancel", ({ params }) => {
      cancelled.add(params.sessionId);
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const { sessionId } = params;
      cancelled.delete(sessionId);
      const n = prompts.get(sessionId) ?? 0;
      prompts.set(sessionId, n + 1);
      const turns = script.turns ?? [{ steps: [{ text: "ok" }] }];
      const turn = turns[Math.min(n, turns.length - 1)];
      const update = (u) => client.notify("session/update", { sessionId, update: u });
      for (const step of turn.steps ?? []) {
        if (cancelled.has(sessionId)) return { stopReason: "cancelled" };
        if (step.text !== undefined) await say(client, sessionId, step.text);
        else if (step.thought !== undefined) await update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } });
        else if (step.echo) {
          const text = params.prompt.map((b) => (b.type === "text" ? b.text : b.type === "resource" ? `[resource ${b.resource.uri}]\n${b.resource.text}` : `[${b.type}]`)).join("\n");
          await say(client, sessionId, `echo:${text}`);
        } else if (step.tool) {
          const t = step.tool;
          await update({
            sessionUpdate: "tool_call",
            toolCallId: t.id,
            title: t.title,
            kind: t.kind ?? "other",
            status: t.status ?? "pending",
            ...(t.content ? { content: toolContent(t.content) } : {}),
            ...(t.locations ? { locations: t.locations } : {}),
            ...(t.rawInput ? { rawInput: t.rawInput } : {}),
          });
        } else if (step.toolUpdate) {
          const t = step.toolUpdate;
          await update({
            sessionUpdate: "tool_call_update",
            toolCallId: t.id,
            ...(t.status ? { status: t.status } : {}),
            ...(t.title ? { title: t.title } : {}),
            ...(t.content ? { content: toolContent(t.content) } : {}),
          });
        } else if (step.permission) {
          const p = step.permission;
          const res = await client.request("session/request_permission", {
            sessionId,
            toolCall: {
              toolCallId: p.id,
              title: p.title,
              kind: p.kind,
              status: "pending",
              ...(p.rawInput ? { rawInput: p.rawInput } : {}),
              ...(p.locations ? { locations: p.locations } : {}),
              ...(p.content ? { content: toolContent(p.content) } : {}),
            },
            options: p.options ?? OPTIONS,
          });
          await say(client, sessionId, `permission:${res.outcome.outcome === "selected" ? res.outcome.optionId : "cancelled"}`);
        } else if (step.write) {
          try {
            await client.request("fs/write_text_file", { sessionId, path: step.write.path, content: step.write.content });
            await say(client, sessionId, "write:ok");
          } catch (error) {
            await say(client, sessionId, `write:failed:${error.message}`);
          }
        } else if (step.read) {
          try {
            const res = await client.request("fs/read_text_file", { sessionId, path: step.read.path, ...(step.read.line ? { line: step.read.line } : {}), ...(step.read.limit ? { limit: step.read.limit } : {}) });
            await say(client, sessionId, `read:${res.content}`);
          } catch (error) {
            await say(client, sessionId, `read:failed:${error.message}`);
          }
        } else if (step.plan) {
          await update({ sessionUpdate: "plan", entries: step.plan.map((e) => ({ priority: "medium", ...e })) });
        } else if (step.usage) {
          await update({ sessionUpdate: "usage_update", used: 1000, size: 200000, cost: { amount: step.usage.cost, currency: "USD" } });
        } else if (step.wait !== undefined) {
          const until = Date.now() + step.wait;
          while (Date.now() < until && !cancelled.has(sessionId)) await new Promise((r) => setTimeout(r, 10));
        } else if (step.crash !== undefined) {
          process.stderr.write("fixture: something went badly wrong\n");
          process.exit(step.crash);
        } else if (step.fail !== undefined) {
          throw new Error(step.fail);
        }
      }
      if (cancelled.has(sessionId)) return { stopReason: "cancelled" };
      return { stopReason: turn.stopReason ?? "end_turn" };
    });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const path = process.env.FRY_ACP_SCRIPT;
  const script = path ? JSON.parse(readFileSync(path, "utf8")) : { turns: [{ steps: [{ text: "hello from the fixture" }] }] };
  process.stderr.write("fixture agent started\n");
  const conn = fixtureAgent(script).connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
  conn.closed.then(() => process.exit(0));
}
