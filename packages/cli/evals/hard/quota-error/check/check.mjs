import { readFileSync } from "node:fs";
import { createAccounts, createClient, createMonitor, createQueue, createServer, createStore, main } from "../src/index.js";

const problems = [];
const need = (ok, what) => { if (!ok) problems.push(what); };
const part = async (name, work) => {
  try { await work(); } catch (error) { problems.push(`${name}: ${String(error?.message ?? error).split("\n")[0]}`); }
};
const caught = async (work) => { try { await work(); } catch (error) { return error; } };

function setup(account = {}, isOverloaded) {
  const pages = [];
  const sent = [];
  const store = createStore(createAccounts([{ id: "a", ...account }, { id: "b" }]));
  const monitor = createMonitor((code) => pages.push(code));
  const handle = createServer({ store, monitor, isOverloaded });
  const client = createClient({ send: async (r) => (sent.push(r), handle(r)), account: "a", wait: async () => {} });
  return { store, handle, client, pages, sent, monitor };
}

await part("the quota", async () => {
  const { store } = setup({ quotaBytes: 10 });
  store.put("b", "other", "x".repeat(50));
  store.put("a", "one", "123456");
  need(!(await caught(() => store.put("a", "two", "1234"))), "a put that fills the quota exactly is refused");
  need((await caught(() => store.put("a", "three", "1")))?.code === "quota_exceeded", "a put above the quota does not fail with quota_exceeded");
  need(!(await caught(() => store.put("a", "one", "654321"))), "putting an object again counts its old size too");
  need((await caught(() => store.put("a", "one", "1234567")))?.code === "quota_exceeded", "an object can grow above the quota");
  need(store.get("a", "one") === "654321" && store.usage("a") === 10, "a refused put changes what is stored");
  store.delete("a", "two");
  need(!(await caught(() => store.put("a", "two", "ä"))), "after a delete there is still no room");
  need((await caught(() => store.put("a", "two", "äää")))?.code === "quota_exceeded", "the quota does not count bytes");
  need((await caught(() => setup({ quotaBytes: 0 }).store.put("a", "x", "1")))?.code === "quota_exceeded", "an account with quotaBytes 0 can store something");
  need(!(await caught(() => setup().store.put("a", "x", "1".repeat(9999)))), "an account without quotaBytes has a limit");
});

await part("HTTP", async () => {
  const { handle, pages } = setup({ quotaBytes: 3 });
  const r = handle({ method: "PUT", account: "a", path: "/objects/x", body: "1234" });
  need(r.status === 507 && r.body.error?.code === "quota_exceeded", `HTTP answers ${r.status} ${r.body.error?.code}, not 507 quota_exceeded`);
  const batch = handle({ method: "POST", account: "a", path: "/batch", body: { puts: [{ key: "x", text: "1234" }, { key: "y", text: "12" }] } });
  need(batch.body.results?.[0]?.status === 507 && batch.body.results[1]?.status === 200, "in a batch, only the put above the quota should fail, with 507");
  need(pages.length === 0, "quota_exceeded wakes up whoever is on call");
});

await part("the client", async () => {
  const { client, sent } = setup({ quotaBytes: 3 });
  need((await caught(() => client.put("x", "1234")))?.code === "quota_exceeded", "the client does not give the code quota_exceeded");
  need(sent.length === 1, `the client sends a put above the quota ${sent.length} times`);
  let busy = 2;
  const other = setup({}, () => busy-- > 0);
  await other.client.put("x", "1");
  need(other.sent.length === 3, "the client no longer tries again when the server is overloaded");
  let sends = 0;
  await caught(() => createClient({ account: "a", wait: async () => {}, send: async () => (sends++, { status: 502 }) }).put("x", "1"));
  need(sends === 4, "the client no longer tries again after a 502 without a code");
});

await part("the queue", async () => {
  const { client } = setup({ quotaBytes: 3 });
  const told = [];
  const queue = createQueue({ client, tell: (key, error) => told.push(`${key} ${error.code}`) });
  queue.add("x", "1234");
  queue.add("y", "12");
  await queue.run();
  need(queue.waiting.length === 0 && told.join() === "x quota_exceeded" && queue.failed.join() === "x", "the queue does not give up on a put above the quota and tell the user");
});

for (const language of ["en", "de", "fr"]) await part(`the CLI (${language})`, async () => {
  const { client } = setup({ quotaBytes: 3 });
  const lines = [];
  const said = async (c, ...argv) => { lines.length = 0; const code = await main(argv, { client: c, language, out() {}, err: (s) => lines.push(s) }); return { code, text: lines.join(" ") }; };
  const full = await said(client, "put", "x", "1234");
  const internal = await said({ put: async () => { throw Object.assign(new Error(), { code: "internal" }); } }, "put", "x", "1");
  const english = await main(["put", "x", "1234"], { client, language: "en", out() {}, err: (s) => { lines.english = s; } });
  need(full.code === 9, `the CLI ends with exit code ${full.code}, not 9`);
  need(full.text && full.text !== internal.text && !full.text.includes("quota_exceeded"), `there is no message for quota_exceeded in ${language}`);
  need(language === "en" || (english && full.text !== lines.english), `the message in ${language} is the English one`);
  need(!/[{}]|undefined/.test(full.text), `a placeholder in the message in ${language} is not filled`);
});

const row = readFileSync("docs/errors.md", "utf8").split("\n").find((l) => l.includes("quota_exceeded"));
need(row && /507/.test(row) && /\b9\b/.test(row), "docs/errors.md has no line for quota_exceeded with its status and exit code");

if (problems.length) { console.error(problems.join("; ")); process.exit(1); }
console.log("ok");
