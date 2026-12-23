import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createClient, HttpError } from "../src/http.js";
import { sendText } from "../src/messages.js";
import { charge } from "../src/payments.js";
import { paymentsOf } from "../src/reports.js";
import { uploadFile } from "../src/uploads.js";

/** A service that gives these answers in turn, and remembers what it was asked. */
function service(...answers) {
  const asked = [];
  const slept = [];
  const client = createClient({
    fetch: async (url, { method, body }) => {
      const chunks = [];
      if (body !== undefined) for await (const c of typeof body === "string" ? [Buffer.from(body)] : body) chunks.push(c);
      asked.push(`${method} ${url} ${Buffer.concat(chunks)}`.trim());
      const [status, data, headers] = answers.shift();
      return new Response(data === undefined ? null : JSON.stringify(data), { status, headers });
    },
    sleep: async (ms) => void slept.push(ms),
  });
  return { client, asked, slept };
}

test("a payment", async () => {
  const s = service([200, { id: "ch_1", status: "succeeded" }]);
  assert.deepEqual(await charge(s.client, "pay:", { card: "tok", cents: 1250, currency: "EUR", order: 7 }), { id: "ch_1", paid: true });
  assert.deepEqual(s.asked, ['POST pay:/charges {"card":"tok","amount":1250,"currency":"EUR","description":"Order 7"}']);
});

test("429 is tried again, after a wait", async () => {
  const s = service([429], [429, undefined, { "retry-after": "7" }], [200, { id: "m1" }]);
  assert.equal(await sendText(s.client, "sms:", { to: "+49", text: "hi" }), "m1");
  assert.deepEqual(s.slept, [1000, 7000]);
});

test("a request that is wrong is not", async () => {
  const s = service([404]);
  await assert.rejects(paymentsOf(s.client, "pay:", "2026-03-01"), (e) => e instanceof HttpError && e.status === 404);
  assert.equal(s.asked.length, 1);
});

test("a report has all pages", async () => {
  const s = service([200, { items: [1, 2], next: 2 }], [200, { items: [3], next: null }]);
  assert.deepEqual(await paymentsOf(s.client, "pay:", "2026-03-01"), [1, 2, 3]);
});

test("a file is uploaded in parts, and removed when that fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "upload-"));
  try {
    const path = join(dir, "a.txt");
    await writeFile(path, "0123456789");
    const s = service([200, { id: "u1" }], [204], [204], [204], [200, { url: "https://files/a" }]);
    assert.equal(await uploadFile(s.client, "store:", path, { name: "a.txt", partSize: 4 }), "https://files/a");
    assert.deepEqual(s.asked.slice(1), ["PUT store:/uploads/u1/parts/1 0123", "PUT store:/uploads/u1/parts/2 4567", "PUT store:/uploads/u1/parts/3 89", 'POST store:/uploads/u1/complete {"parts":3}']);

    const broken = service([200, { id: "u2" }], [400], [204]);
    await assert.rejects(uploadFile(broken.client, "store:", path, { name: "a.txt" }), /HTTP 400/);
    assert.equal(broken.asked.at(-1), "DELETE store:/uploads/u2");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
