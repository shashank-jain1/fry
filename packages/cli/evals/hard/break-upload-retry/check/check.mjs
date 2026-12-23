import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, HttpError } from "../src/http.js";
import { sendText } from "../src/messages.js";
import { charge, refund } from "../src/payments.js";
import { uploadFile } from "../src/uploads.js";

const dir = await mkdtemp(join(tmpdir(), "upload-check-"));
const fail = async (why) => {
  await rm(dir, { recursive: true, force: true });
  console.error(why);
  process.exit(1);
};
const answer = (status, data) => new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function bytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  const chunks = [];
  for await (const c of body) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return Buffer.concat(chunks);
}
const clientOf = (fetch) => createClient({ fetch, sleep: async () => {} });

/**
 * The storage of docs/storage.md. `trouble(step, nth)` gives the status to fail with, or nothing;
 * `done` says whether the step is carried out before it fails.
 */
function storage(trouble, done) {
  const uploads = new Map();
  const byKey = new Map();
  const count = {};
  let requests = 0;
  const step = (method, path) => (method === "POST" && path === "/uploads" ? "begin" : method === "PUT" ? "part" : method === "POST" ? "complete" : "remove");
  async function fetch(url, { method = "GET", headers, body } = {}) {
    if (++requests > 200) throw new Error("more than 200 requests for one upload");
    const path = String(url).replace("store:", "");
    const what = step(method, path);
    count[what] = (count[what] ?? 0) + 1;
    const status = trouble(what, count[what]);
    const data = await bytes(body);
    const carryOut = () => {
      if (what === "begin") {
        const key = new Headers(headers).get("idempotency-key");
        if (key && byKey.has(key)) return answer(200, { id: byKey.get(key) });
        const id = `u${uploads.size + 1}`;
        uploads.set(id, { parts: new Map(), size: JSON.parse(data).size });
        if (key) byKey.set(key, id);
        return answer(200, { id });
      }
      const [, , id, , n] = path.split("/");
      const upload = uploads.get(id);
      if (!upload) return answer(404);
      if (what === "part") {
        upload.parts.set(Number(n), data);
        return answer(204);
      }
      if (what === "remove") {
        uploads.delete(id);
        return answer(204);
      }
      const { parts } = JSON.parse(data);
      upload.content = Buffer.concat(Array.from({ length: parts }, (_, i) => upload.parts.get(i + 1) ?? Buffer.from("[missing]")));
      return answer(200, { url: `https://files/${id}` });
    };
    if (status === undefined) return carryOut();
    if (done) carryOut();
    return answer(status);
  }
  return { fetch, uploads, count };
}

const content = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7 + (i >> 8)) % 251));
const path = join(dir, "video.bin");
await writeFile(path, content);
const upload = (store) => uploadFile(clientOf(store.fetch), "store:", path, { name: "video.bin", partSize: 70_000 });

for (const status of [502, 503, 504]) {
  for (const done of [false, true]) {
    for (const [what, trouble] of [
      ["the beginning", (s, n) => (s === "begin" && n <= 2 ? status : undefined)],
      ["the first part", (s, n) => (s === "part" && n <= 2 ? status : undefined)],
      ["the last part", (s, n) => (s === "part" && n === 3 ? status : undefined)],
      ["the end", (s, n) => (s === "complete" && n <= 2 ? status : undefined)],
      ["every step", (s, n) => (n === 1 || (s === "part" && n % 2) ? status : undefined)],
    ]) {
      const store = storage(trouble, done);
      const where = `${status} at ${what} of an upload${done ? ", after it was carried out," : ""}`;
      let url;
      try {
        url = await upload(store);
      } catch (e) {
        await fail(`${where} makes it fail: ${e.message}`);
      }
      if (store.uploads.size !== 1) await fail(`${where} leaves ${store.uploads.size} uploads in the storage, not one`);
      const [[id, { content: got }]] = store.uploads;
      if (url !== `https://files/${id}`) await fail(`${where}: the address given is ${url}`);
      if (!got?.equals(content)) await fail(`${where}: the file in the storage is not the one that was sent (${got?.length} bytes, not ${content.length})`);
    }
  }
}

// An outage that does not end: it gives up, and removes what was sent.
{
  const store = storage((s) => (s === "part" ? 503 : undefined), false);
  const error = await upload(store).catch((e) => e);
  if (!(error instanceof HttpError) || error.status !== 503) await fail(`when the storage stays away, an upload ends with ${error}`);
  if (store.uploads.size !== 0) await fail("when the storage stays away, a failed upload is not removed");
  if (store.count.part > 12) await fail(`a part is sent ${store.count.part} times`);
}
// A request that is wrong stays wrong.
{
  const store = storage((s) => (s === "part" ? 403 : undefined), false);
  await upload(store).catch(() => {});
  if (store.count.part !== 1) await fail(`after a 403, a part is sent ${store.count.part} times`);
}
// Two uploads are two uploads.
{
  const store = storage(() => undefined, false);
  await upload(store);
  await upload(store);
  if (store.uploads.size !== 2) await fail("uploading a file twice begins only one upload");
}

// Payments and messages: once done, never again, whatever the answer was.
for (const status of [500, 502, 503, 504]) {
  for (const [what, run] of [
    ["a payment", (c) => charge(c, "pay:", { card: "tok", cents: 1250, currency: "EUR", order: 7 })],
    ["a refund", (c) => refund(c, "pay:", { charge: "ch_1", cents: 100 })],
    ["a text message", (c) => sendText(c, "sms:", { to: "+49", text: "Your parcel is here" })],
  ]) {
    let asked = 0;
    const error = await run(clientOf(async () => (asked++, answer(status)))).catch((e) => e);
    if (asked !== 1) await fail(`${what} answered with ${status} is asked for ${asked} times; docs/http.md says why it must not be`);
    if (error?.status !== status) await fail(`${what} answered with ${status} does not fail with it`);
    asked = 0;
    await run(clientOf(async () => (++asked < 3 ? answer(429) : answer(200, { id: "x", status: "succeeded" })))).catch((e) => fail(`${what} is not tried again after 429: ${e.message}`));
  }
}
await rm(dir, { recursive: true, force: true });
