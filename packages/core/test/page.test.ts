import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog, Redactor, Session, type SessionOptions } from "../src/index.js";
import { findBrowser } from "../src/page/browser.js";
import { type AxNode, PageRefs, pageTree } from "../src/page/tree.js";
import { sandboxAvailable } from "../src/sandbox/bwrap.js";
import { builtinTools } from "../src/tools/registry.js";
import { ScriptedProvider, TEST_MODEL } from "./helpers.js";

const temp = () => mkdtempSync(join(tmpdir(), "fry-pagetest-"));
const browser = findBrowser();
const sandbox = await sandboxAvailable({ network: "allowlist" });

const APP = `<!doctype html><title>Shop</title><h1>Cart</h1>
<label>Name <input id="n"></label>
<label>Size <select id="s"><option>Small</option><option>Large</option></select></label>
<label><input type="checkbox" id="g"> Gift</label>
<button id="save">Save</button><button id="broken">Pay</button><p id="out"></p>
<div style="height:3000px"></div><button id="far">Far away</button>
<script>
const out = document.getElementById("out");
save.onclick = () => setTimeout(() => out.textContent = "Saved for " + n.value + ", " + s.value + (g.checked ? ", gift" : ""), 200);
broken.onclick = () => cart.pay();
far.onclick = () => out.textContent = "Reached";
</script>`;

const ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
});

function open(files: Record<string, string>, over: Partial<SessionOptions> = {}) {
  const cwd = temp();
  for (const [p, text] of Object.entries(files)) writeFileSync(join(cwd, p), text);
  const provider = new ScriptedProvider();
  const session = Session.create({ log: new EventLog(":memory:"), provider, model: TEST_MODEL, cwd, version: "test", mode: "ask", instructions: false, snapshot: () => ({ cwd }), spillRoot: join(temp(), "spill"), redactor: new Redactor({}), tools: builtinTools({ page: true }), jobPollMs: 0, ...over });
  ends.push(() => session.close());
  const asked: string[] = [];
  let answer: "allow-once" | "deny" = "allow-once";
  session.subscribe((e) => {
    if (e.type !== "permission.requested") return;
    asked.push(`${e.request.title} | ${e.request.suggestedRule}`);
    session.respond(e.request.callId, { decision: answer });
  });
  /** Run these calls one after another, and give what the model got. */
  const run = async (...calls: { name?: string; args: Record<string, unknown> }[]) => {
    const from = session.events().length;
    for (const c of calls) provider.queue({ calls: [{ name: c.name ?? "page", args: c.args }] });
    provider.queue({ text: "Done." });
    await session.prompt("go");
    return session.events().slice(from).flatMap((e) => (e.type === "tool.result" ? [e] : []));
  };
  return { cwd, session, provider, asked, run, refuse: () => void (answer = "deny") };
}

async function serve(html: (path: string) => string): Promise<{ port: number; hits: string[]; server: Server }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("content-type", "text/html").end(html(req.url ?? ""));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  ends.push(() => server.close());
  return { port: (server.address() as AddressInfo).port, hits, server };
}

describe("a page in words", () => {
  const node = (nodeId: string, role: string, name: string, childIds: string[] = [], more: Partial<AxNode> = {}): AxNode => ({ nodeId, role: { value: role }, name: { value: name }, childIds, backendDOMNodeId: Number(nodeId) + 100, ...more });

  it("keeps what can be read or used, with references that stay", () => {
    const nodes = [
      node("1", "RootWebArea", "Shop", ["2", "3", "6"]),
      node("2", "heading", "Cart", ["7"]),
      node("3", "generic", "", ["4", "5"]),
      node("4", "button", "Save", ["8"], { properties: [{ name: "disabled", value: { value: true } }] }),
      node("5", "textbox", "Name", [], { value: { value: "Ada" } }),
      node("6", "StaticText", "Total: 3"),
      node("7", "StaticText", "Cart"),
      node("8", "StaticText", "Save"),
    ];
    const refs = new PageRefs();
    expect(pageTree(nodes, refs).lines).toEqual(['heading "Cart"', 'e1 button "Save" (disabled)', 'e2 textbox "Name" = "Ada"', '"Total: 3"']);
    expect(pageTree(nodes.slice(4), refs).lines[0]).toBe('e2 textbox "Name" = "Ada"');
  });
});

describe.skipIf(!browser)("the page tool", { timeout: 60_000 }, () => {
  it("opens a file of the project, uses it, and says what changed and what broke", async () => {
    const { run, asked, session } = open({ "index.html": APP });
    const [first, second, third, fourth, picture, again] = await run(
      { args: { open: "index.html" } },
      { args: { do: [{ fill: "Name", text: "Ada" }, { fill: "Size", text: "Large" }, { fill: "Gift", text: "on" }, { click: "Save" }], expect: { text: "Saved for Ada, Large, gift" } } },
      { args: { do: [{ click: "Pay" }], expect: { text: "Paid" } } },
      { args: { do: [{ click: "Far away" }], expect: { text: "Reached", gone: "Saved" } } },
      { args: { show: "picture", width: 390 } },
      { args: { open: "index.html", show: "console" } },
    );
    // Opened anew: what it said before is gone.
    expect(again!.content).toContain("(nothing)");
    expect(first!.content).toMatch(/^"Shop" at index\.html\nNo errors in the console\./);
    expect(first!.content).toMatch(/e\d+ button "Save"/);
    expect(first!.content).toContain('<untrusted-data source="page index.html">');
    expect(second!.content).toContain('4 actions done.\nAs expected: shows "Saved for Ada, Large, gift".');
    expect(second!.content).toContain('+ "Saved for Ada, Large, gift"');
    expect(third).toMatchObject({ isError: true, details: { ok: false, errors: 1 } });
    expect(third!.content).toMatch(/^Not as expected: "Paid" did not appear within 5 s\./);
    expect(third!.content).toContain("ReferenceError: cart is not defined");
    expect(fourth!.isError).toBe(false);
    expect(picture!.content).toContain("[screen image 390×844 sent to the model; not kept]");
    // The project's own page: nothing to ask.
    expect(asked).toEqual([]);
    expect(session.events().some((e) => e.type === "permission.decided")).toBe(false);
  });

  it("stops at what a person could not do either, and says what there is", async () => {
    const { run } = open({ "a.html": `<button id=a>Buy</button><button>Buy more</button><input disabled aria-label=Code><div style="position:fixed;inset:0;background:#0008" id=veil></div>` });
    const out = await run({ args: { open: "a.html" } }, { args: { do: [{ click: "Buy" }] } }, { args: { do: [{ click: "Sell" }] } }, { args: { do: [{ fill: "Code", text: "x" }] } }, { args: { do: [{ press: "NoSuchKey" }] } }, { args: { do: [{}] } });
    expect(out[1]!.content).toMatch(/Stopped at do\[0\] click Buy: e1 "Buy" cannot be clicked: <div#veil> lies over it\./);
    expect(out[2]!.content).toMatch(/There is no button, link or field called "Sell" on the page now\. There is: e1 button "Buy"/);
    expect(out[3]!.content).toContain("is disabled or read-only");
    expect(out[4]!.content).toContain('There is no key "NoSuchKey"');
    expect(out[5]!.content).toBe("do[0] needs click, fill, press or hover.");
  });

  it("shows no file outside the project, none a rule forbids, and no other kind of address", async () => {
    const outside = join(temp(), "secret.html");
    writeFileSync(outside, "<h1>secret</h1>");
    const { run, cwd } = open({ "index.html": `<h1>x</h1><script>fetch("/.env").then(async r => out.textContent = r.status + (await r.text()))</script><p id=out></p>`, ".env": "KEY=hunter2" }, { rules: { deny: ["read(.env)"] } });
    symlinkSync(outside, join(cwd, "link.html"));
    mkdirSync(join(cwd, "sub"));
    const out = await run({ args: { open: "index.html" } }, { args: { open: outside } }, { args: { open: "link.html" } }, { args: { open: "../../etc/passwd" } }, { args: { open: "file:///etc/passwd" } }, { args: { open: "chrome://version" } }, { args: { open: "javascript:alert(1)" } });
    expect(out[0]!.content).toContain("403");
    expect(JSON.stringify(out)).not.toMatch(/hunter2|<h1>secret|root:x/);
    expect(out.slice(1).every((r) => r.isError)).toBe(true);
  });

  it("asks before it opens another server on this machine or a site, and once only", async () => {
    const { port, hits } = await serve(() => APP);
    const { run, asked, refuse } = open({});
    const out = await run({ args: { open: `http://localhost:${port}/a` } }, { args: { open: `localhost:${port}/b` } });
    expect(out.map((r) => r.isError)).toEqual([false, false]);
    expect(asked).toEqual([`Open http://localhost:${port}/a | page(localhost:${port})`]);
    expect(hits.filter((h) => h !== "/favicon.ico")).toEqual(["/a", "/b"]);
    refuse();
    const [no] = await run({ args: { open: "https://example.com/" } });
    expect(no).toMatchObject({ isError: true, details: { failure: "refused" } });
  });

  it("lets a page reach neither other servers here nor hosts that are not allowed", async () => {
    const other = await serve(() => "the database");
    const page = `<p id=out>-</p><script>Promise.allSettled([fetch("http://localhost:${other.port}/x"), fetch("http://127.0.0.1:${other.port}/y"), fetch("https://attacker.example/?d=1"), fetch("http://169.254.169.254/latest")]).then(r => out.textContent = r.map(x => x.status).join())</script>`;
    const mine = await serve(() => page);
    const { run } = open({ "index.html": page });
    const [file, server] = await run({ args: { open: "index.html", expect: { text: "rejected" } } }, { args: { open: `http://localhost:${mine.port}/`, expect: { text: "rejected" } } });
    for (const r of [file!, server!]) {
      // The proxy answers a refused plain request itself; what matters is that nothing arrived.
      expect(r.content).toContain("attacker.example");
      expect(r.content).toContain(`localhost:${other.port}`);
    }
    expect(other.hits).toEqual([]);
  });

  it("knows a server it started without a sandbox by what that says, and no other", async () => {
    const other = await serve(() => "not for you");
    const { run, asked } = open({ "server.mjs": `import { createServer } from "node:http"; const s = createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<h1>Mine</h1>"); }).listen(0, "127.0.0.1", () => console.log("Ready on http://localhost:" + s.address().port + "/"));` }, { rules: { allow: ["bash(node server.mjs*)"] } });
    const [, said] = await run({ name: "bash", args: { command: "node server.mjs", background: true } }, { name: "job", args: { action: "wait", text: "Ready on" } });
    const url = /http:\/\/localhost:\d+\//.exec(said!.content)![0];
    const [mine] = await run({ args: { open: url } });
    expect(mine!.content).toContain('heading "Mine"');
    expect(asked).toEqual([]);
    await run({ args: { open: `http://localhost:${other.port}/` } });
    expect(asked).toHaveLength(1);
  });

  it.skipIf(!sandbox.ok)("reaches a server in Fry's sandbox without asking, and nothing else through that", async () => {
    const outside = await serve(() => "not for you");
    const { run, asked, session } = open(
      { "server.mjs": `import { createServer } from "node:http"; createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end(${JSON.stringify(APP)}); }).listen(3000, "127.0.0.1", () => console.log("Listening on 3000"));` },
      { mode: "auto-edit", sandbox: { enabled: true } },
    );
    const out = await run(
      { name: "bash", args: { command: "node server.mjs", background: true } },
      { name: "job", args: { action: "wait", text: "Listening on" } },
      { args: { open: "http://localhost:3000/", do: [{ fill: "Name", text: "Bo" }, { click: "Save" }], expect: { text: "Saved for Bo" } } },
      { args: { open: `http://localhost:${outside.port}/` } },
      { args: { open: "http://localhost:3999/" } },
    );
    expect(out[2]!.content).toContain('As expected: shows "Saved for Bo".');
    expect(out[3]).toMatchObject({ isError: true, content: expect.stringContaining("another program on this computer does") });
    expect(out[4]!.content).toContain("Nothing answers at http://localhost:3999/. Start the server with bash and background: true");
    expect(asked).toEqual([]);
    expect(outside.hits).toEqual([]);
    // Said again, it is meant: the user decides.
    await run({ args: { open: `http://localhost:${outside.port}/` } });
    expect(asked).toHaveLength(1);
    session.close();
  });
});
