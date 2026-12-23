#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json`, for tests.
// The user message picks a script:
//   "edit <path>"  asks to Edit <path>, writes it when allowed, then answers
//   "bash"         asks to run a command
//   "todo"         sends a TodoWrite
//   "wait"         streams one word, then waits to be interrupted
//   "fail"         ends the turn with an error result
//   "fry <tool> <json>"  asks for mcp__fry__<tool>, then calls it on the --mcp-config server
//   "slow"         runs a command for a while; messages sent meanwhile go in after it
//   "late"         answers, and takes a while to end; a message sent meanwhile gets a turn of its own
//   anything else  streams "echo: <text>"
// Every turn's result carries usage. Logs its argv to $FAKE_CLAUDE_ARGS when set.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.FAKE_CLAUDE_ARGS) writeFileSync(process.env.FAKE_CLAUDE_ARGS, JSON.stringify(process.argv.slice(2)));
const sid = (() => {
  const a = process.argv;
  const i = a.indexOf("--session-id") >= 0 ? a.indexOf("--session-id") : a.indexOf("--resume");
  return i >= 0 ? a[i + 1] : "none";
})();
let mode = process.argv[process.argv.indexOf("--permission-mode") + 1];
const ALIASES = { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5", haiku: "claude-haiku-5-5" };
const modelArg = process.argv.includes("--model") ? process.argv[process.argv.indexOf("--model") + 1] : undefined;
let model = ALIASES[modelArg] ?? modelArg ?? "claude-sonnet-5-5";
let initSent = false;
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const log = (s) => process.env.FAKE_CLAUDE_LOG && appendFileSync(process.env.FAKE_CLAUDE_LOG, `${s}\n`);
const pending = new Map();
let n = 0;
let waiting;

const ask = (tool_name, input, tool_use_id) =>
  new Promise((resolve) => {
    const id = `req-${++n}`;
    pending.set(id, resolve);
    out({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name, display_name: tool_name, input, tool_use_id } });
  });
const text = (t) => {
  if (!initSent) {
    initSent = true;
    out({ type: "system", subtype: "init", session_id: sid, model });
  }
  for (const word of t.split(/(?<= )/)) out({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } } });
  out({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", model, content: [{ type: "text", text: t }] } });
};
// Like claude: the cost is a running total for the process.
let cost = 0;
const result = (extra = {}) => out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: sid, total_cost_usd: (cost += 0.01), usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, result: "", ...extra });
const toolUse = (id, name, input) => out({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id, content, is_error = false) => out({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

// Messages sent during a turn; claude echoes each one when it takes it up.
const queue = [];
let busy = false;
const words = (m) => (typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content));
const takeUp = (m) => {
  out({ type: "user", uuid: m.uuid, isReplay: true, message: m.message });
  return words(m).split("\n\n").at(-1);
};
async function run() {
  busy = true;
  while (queue.length > 0) {
    const m = queue.shift();
    takeUp(m);
    await turn(words(m));
  }
  busy = false;
}

async function turn(prompt) {
  log(`mode:${mode} prompt:${prompt}`);
  // Fry's notes come first; the script is in the user's own words, after them.
  if (/^<(sent-while-working|environment|tools-update|project-instructions|earlier-conversation|memory)/.test(prompt)) prompt = prompt.split("\n\n").at(-1);
  if (prompt.startsWith("edit ")) {
    const path = prompt.slice(5).trim();
    const input = { file_path: path, old_string: "", new_string: "edited\n" };
    toolUse("tu1", "Edit", input);
    const answer = await ask("Edit", input, "tu1");
    if (answer.behavior === "allow") {
      writeFileSync(path, "edited\n");
      toolResult("tu1", "The file was updated.");
      text("Edited it.");
    } else {
      toolResult("tu1", `Permission denied: ${answer.message}`, true);
      text("I was not allowed.");
    }
    return result();
  }
  if (prompt === "bash") {
    const input = { command: "rm -rf build", description: "Clean the build" };
    toolUse("tu2", "Bash", input);
    const answer = await ask("Bash", input, "tu2");
    toolResult("tu2", answer.behavior === "allow" ? "done" : "denied", answer.behavior !== "allow");
    text(answer.behavior);
    return result();
  }
  if (prompt === "many edits") {
    toolUse("tu8", "mcp__fry__edit", { changes: [{ path: "a.js", old_string: "1", new_string: "2" }, { path: "b.js", old_string: "3", new_string: "4" }] });
    toolResult("tu8", "Made 2 edits in 2 files (+2 −2).");
    text("Done.");
    return result();
  }
  if (prompt.startsWith("search ")) {
    const input = { query: prompt.slice(7) };
    toolUse("tu9", "WebSearch", input);
    const answer = await ask("WebSearch", input, "tu9");
    toolResult("tu9", answer.behavior === "allow" ? "found" : "denied", answer.behavior !== "allow");
    text(answer.behavior);
    return result();
  }
  if (prompt === "todo") {
    toolUse("tu3", "TodoWrite", { todos: [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }] });
    toolResult("tu3", "ok");
    text("Planned.");
    return result();
  }
  if (prompt === "read") {
    toolUse("tu4", "Read", { file_path: "/x/a.ts" });
    toolResult("tu4", "1\tconst a = 1;");
    text("Read it.");
    return result();
  }
  if (prompt === "wait") {
    text("working ");
    await new Promise((r) => (waiting = r));
    return result({ subtype: "error_during_execution", is_error: true });
  }
  if (prompt.startsWith("fry ")) {
    const [, tool, ...rest] = prompt.split(" ");
    const args = rest.length ? JSON.parse(rest.join(" ")) : {};
    const name = `mcp__fry__${tool}`;
    toolUse("tu5", name, args);
    const answer = await ask(name, args, "tu5");
    log(`fry-permission:${answer.behavior}`);
    if (answer.behavior !== "allow") {
      toolResult("tu5", "denied", true);
      text("denied");
      return result();
    }
    const at = process.argv.indexOf("--mcp-config");
    const server = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers.fry;
    const rpc = async (method, params) => {
      const res = await fetch(server.url, { method: "POST", headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }) });
      const text = await res.text();
      // A tool call is answered with an event stream, everything else with plain JSON.
      return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text).result;
    };
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "1" } });
    const listed = await rpc("tools/list", {});
    log(`fry-tools:${listed.tools.map((t) => t.name).join(",")}`);
    const called = await rpc("tools/call", { name: tool, arguments: args, _meta: { "claudecode/toolUseId": "tu5" } });
    const textOut = called.content.filter((c) => c.type === "text").map((c) => c.text).join("");
    const images = called.content.filter((c) => c.type === "image").length;
    toolResult("tu5", textOut, called.isError);
    text(`tool said: ${textOut}${images ? ` (+${images} image)` : ""}`);
    return result();
  }
  if (prompt === "slow") {
    toolUse("tu6", "Bash", { command: "sleep 1" });
    await new Promise((r) => setTimeout(r, 150));
    toolResult("tu6", "slept");
    const said = queue.splice(0).map(takeUp);
    text(`did it, and: ${said.join(", ")}`);
    return result();
  }
  if (prompt === "late") {
    text("almost done");
    await new Promise((r) => setTimeout(r, 150));
    return result();
  }
  if (prompt === "fail") return result({ subtype: "error_during_execution", is_error: true, result: "Invalid API key · Please run /login" });
  if (prompt === "die") process.exit(3);
  text(`echo: ${prompt}`);
  return result();
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_response") {
    const r = pending.get(m.response.request_id);
    pending.delete(m.response.request_id);
    r?.(m.response.response);
  } else if (m.type === "control_request") {
    if (m.request.subtype === "interrupt") waiting?.();
    if (m.request.subtype === "cancel_async_message") {
      const at = queue.findIndex((q) => q.uuid === m.request.message_uuid);
      if (at >= 0) queue.splice(at, 1);
    }
    if (m.request.subtype === "set_permission_mode") mode = m.request.mode;
    if (m.request.subtype === "set_model") model = ALIASES[m.request.model] ?? m.request.model ?? "claude-sonnet-5-5";
    log(`control:${m.request.subtype}${m.request.mode ? `:${m.request.mode}` : ""}${m.request.model ? `:${m.request.model}` : ""}`);
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
  } else if (m.type === "user") {
    queue.push(m);
    if (!busy) void run();
  }
});
void readFileSync;
