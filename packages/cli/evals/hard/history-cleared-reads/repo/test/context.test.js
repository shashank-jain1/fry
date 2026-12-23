import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheIsCold, planPrune } from "../src/prune.js";
import { Session } from "../src/session.js";
import { conversationFor } from "../src/view.js";

const call = (id, name, args) => ({ type: "assistant.message", parts: [{ type: "toolCall", id, name, args }] });
const result = (callId, name, chars, isError = false) => ({ type: "tool.result", callId, name, content: "x".repeat(chars), isError });

function session(...steps) {
  const s = new Session({}, () => 1000);
  for (const e of steps.flat()) s.record(e);
  return s;
}
const read = (id, path, chars, args = {}) => [call(id, "read", { path, ...args }), result(id, "read", chars)];
const bash = (id, chars) => [call(id, "bash", { command: `run ${id}` }), result(id, "bash", chars)];
const protect = (protectTokens) => ({ protectTokens });

test("old output is cleared, the newest stays", () => {
  const s = session(bash("a", 8000), bash("b", 8000), bash("c", 8000));
  assert.deepEqual(planPrune(s.events, protect(3000)).callIds, ["a"]);
  assert.deepEqual(planPrune(s.events, protect(0)).callIds, ["a", "b", "c"]);
  assert.deepEqual(planPrune(s.events, protect(3000), false).callIds, ["a", "b", "c"]);
});

test("short results stay", () => {
  const s = session(bash("a", 999), bash("b", 1000), bash("c", 4000));
  assert.deepEqual(planPrune(s.events, protect(1000)).callIds, ["b"]);
});

test("reading a file again makes the first read redundant", () => {
  const s = session(read("r1", "src/a.js", 8000), read("r2", "src/b.js", 8000), read("r3", "src/a.js", 8000));
  assert.deepEqual(planPrune(s.events, protect(100_000)).callIds, ["r1"]);
});

test("what was cleared is not cleared again, unless that was rewound", () => {
  const s = session(bash("a", 8000), bash("b", 8000));
  const pruned = s.record({ type: "context.pruned", callIds: ["a"], freedTokens: 1900 });
  assert.match(conversationFor(s.events)[1].content, /^\[Output cleared/);
  assert.deepEqual(planPrune(s.events, protect(0)).callIds, ["b"]);
  s.record({ type: "conversation.rewound", toSeq: pruned.seq - 1 });
  assert.deepEqual(planPrune(s.events, protect(0)).callIds, ["a", "b"]);
});

test("a session clears when it is large", () => {
  const s = session(bash("a", 100_000), bash("b", 100_000), bash("c", 200_000));
  assert.deepEqual(s.tidy().callIds, ["a", "b"]);
  assert.equal(s.size < 60_000, true);
  assert.equal(s.tidy(), undefined);
});

test("the cache is cold after its lifetime", () => {
  const events = [{ type: "assistant.message", parts: [], seq: 1, ts: 0 }];
  assert.equal(cacheIsCold(events, 6 * 60_000, "short"), true);
  assert.equal(cacheIsCold(events, 6 * 60_000, "long"), false);
});
