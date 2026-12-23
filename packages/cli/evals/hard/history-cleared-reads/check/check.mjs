import { planPrune } from "../src/prune.js";
import { Session } from "../src/session.js";
import { estimateConversationTokens } from "../src/tokens.js";
import { conversationFor } from "../src/view.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const call = (id, name, args) => ({ type: "assistant.message", parts: [{ type: "toolCall", id, name, args }] });
const result = (callId, name, chars, isError = false) => ({ type: "tool.result", callId, name, content: "x".repeat(chars), isError });
const read = (id, path, chars, args = {}, isError = false) => [call(id, "read", { path, ...args }), result(id, "read", chars, isError)];
const bash = (id, chars) => [call(id, "bash", { command: `run ${id}` }), result(id, "bash", chars)];
const summary = (firstKeptSeq) => ({ type: "context.compacted", summary: "What happened.", firstKeptSeq });

function session(...steps) {
  const s = new Session({}, () => 1000);
  for (const e of steps.flat()) s.record(e);
  return s;
}
const size = (events) => estimateConversationTokens(conversationFor(events));
/** The conversation's own size before and after says what was freed. */
function plan(why, s, protectTokens, want, protectAll = true) {
  const got = planPrune(s.events, { protectTokens }, protectAll);
  if (got.callIds.join() !== want.join()) fail(`${why}: clears [${got.callIds}], not [${want}]`);
  const after = [...s.events, { type: "context.pruned", callIds: got.callIds, seq: s.events.length + 1, ts: 1000 }];
  const freed = size(s.events) - size(after);
  if (got.freedTokens !== freed) fail(`${why}: says it frees ${got.freedTokens} tokens, but the conversation gets ${freed} smaller`);
}

const HUGE = 1_000_000;
plan("a look at some lines after a full read", session(read("r1", "a.js", 9000), read("r2", "a.js", 2000, { offset: 10, limit: 10 })), HUGE, []);
plan("a look with only a limit", session(read("r1", "a.js", 9000), read("r2", "a.js", 2000, { limit: 10 })), HUGE, []);
plan("a look with offset 0", session(read("r1", "a.js", 9000), read("r2", "a.js", 2000, { offset: 0 })), HUGE, []);
plan("a full read after looks at some lines", session(read("r1", "a.js", 2000, { limit: 10 }), read("r2", "a.js", 9000), read("r3", "a.js", 2000, { limit: 10 })), HUGE, ["r1"]);
plan("a full read, some lines, and a full read", session(read("r1", "a.js", 9000), read("r2", "a.js", 2000, { limit: 10 }), read("r3", "a.js", 9000)), HUGE, ["r1", "r2"]);
plan("a full read, then one that failed", session(read("r1", "a.js", 9000), read("r2", "a.js", 1200, {}, true)), HUGE, []);
plan("a full read, then one that has not come back", session(read("r1", "a.js", 9000), call("r2", "read", { path: "a.js" })), HUGE, []);
plan("redundant reads and the protected tokens", session(bash("b1", 4000), read("r1", "a.js", 8000), read("r2", "a.js", 8000)), 2500, ["r1"]);
plan("a failed read counts as output", session(bash("b1", 4000), bash("b2", 4000), read("r1", "a.js", 4000, {}, true)), 1500, ["b1"]);

{
  const s = session(bash("a", 8000), bash("b", 8000), read("r1", "a.js", 8000), { type: "user.message", text: "go on" }, read("r2", "b.js", 8000), bash("c", 8000));
  s.record(summary(7));
  plan("after a summary", s, 1000, ["r2"]);
  plan("after a summary, nothing protected", s, 0, ["r2", "c"], false);
  s.record({ type: "conversation.rewound", toSeq: s.events.length - 1 });
  plan("after a summary that was rewound", s, 1000, ["a", "b", "r1", "r2"]);
}
{
  const s = session(read("r1", "a.js", 9000), { type: "user.message", text: "again" }, read("r2", "a.js", 9000));
  s.record({ type: "conversation.rewound", toSeq: 3 });
  plan("a full read that was rewound", s, HUGE, []);
  s.record({ type: "conversation.restored", rewindSeq: 6 });
  plan("a full read that was rewound and shown again", s, HUGE, ["r1"]);
}
{
  // Two parallel calls in one message; the results come back in another order.
  const s = session({ type: "assistant.message", parts: [...call("r1", "read", { path: "a.js", limit: 5 }).parts, ...call("r2", "read", { path: "a.js" }).parts] }, result("r1", "read", 3000), result("r2", "read", 9000));
  plan("parallel reads", s, HUGE, ["r1"]);
}
{
  const s = new Session({ pruneAt: 5000, minTokens: 5000, protectTokens: 2000, cache: "long" }, () => 1000);
  for (const e of [...bash("a", 30_000), ...bash("b", 30_000), ...bash("c", 30_000), ...bash("d", 30_000)]) s.record(e);
  s.record(summary(7));
  if (s.tidy()) fail("a session clears although only 0 tokens would be freed: the rest is summarised already");
}

// Whatever the session looks like, the rules of docs/context.md hold.
let seed = 7;
const random = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const pick = (list) => list[Math.floor(random() * list.length)];
for (let round = 0; round < 400; round++) {
  const s = new Session({}, () => 1000);
  const starts = [];
  const rewinds = [];
  const n = 4 + Math.floor(random() * 16);
  for (let k = 0; k < n; k++) {
    const what = random();
    const id = `c${k}`;
    starts.push(s.events.length + 1);
    if (what < 0.55) for (const e of read(id, pick(["a.js", "b.js"]), pick([400, 1500, 4000, 9000]), pick([{}, {}, { limit: 5 }, { offset: 3 }]), random() < 0.15)) s.record(e);
    else if (what < 0.8) for (const e of bash(id, pick([400, 1500, 9000]))) s.record(e);
    else if (what < 0.87) s.record(summary(pick(starts)));
    else if (what < 0.92) rewinds.push(s.record({ type: "conversation.rewound", toSeq: pick(starts) - 1 }).seq);
    else if (what < 0.96 && rewinds.length) s.record({ type: "conversation.restored", rewindSeq: rewinds.pop() });
    else s.record({ type: "context.pruned", callIds: planPrune(s.events, { protectTokens: 3000 }).callIds });
  }
  const protectTokens = pick([0, 1000, 3000, 6000]);
  // What the model is shown, and which call each result belongs to.
  const args = new Map(s.events.flatMap((e) => (e.type === "assistant.message" ? e.parts.map((p) => [p.id, p]) : [])));
  const shown = conversationFor(s.events).filter((m) => m.role === "tool" && !m.content.startsWith("[Output cleared"));
  const want = [];
  const whole = new Set();
  let kept = 0;
  for (const m of shown.toReversed()) {
    const { name, args: a } = args.get(m.callId);
    const isRead = name === "read" && !m.isError;
    const old = isRead && whole.has(a.path);
    if (isRead && a.offset === undefined && a.limit === undefined) whole.add(a.path);
    if (!old && kept < protectTokens) kept += Math.ceil(m.content.length / 4);
    else if (m.content.length >= 1000) want.unshift(m.callId);
  }
  plan(`session ${round}, with ${protectTokens} tokens protected`, s, protectTokens, want);
}
