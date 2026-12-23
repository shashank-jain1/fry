import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/index.js";

const start = () => {
  const app = createApp({ now: () => Date.UTC(2026, 4, 4, 12), fetchBytes: async (url) => `from ${url}` });
  return { app, id: app.users.signUp("Ada").id };
};

test("the three ways to upload", async () => {
  const { app, id } = start();
  app.form.submit(id, [{ name: "a.txt", bytes: "a" }]);
  assert.equal(app.api.handle({ method: "PUT", userId: id, path: "/files/b.txt", body: "b" }).status, 200);
  await app.imports.fromUrl(id, "https://example.com/c.txt");
  assert.deepEqual(app.files.list(id), ["Welcome.txt", "a.txt", "b.txt", "c.txt"]);
});

test("a form is taken as a whole or not at all", () => {
  const { app, id } = start();
  assert.throws(() => app.form.submit(id, [{ name: "a.txt", bytes: "a" }, { name: "b/c", bytes: "" }]), { code: "invalid" });
  assert.deepEqual(app.files.list(id), ["Welcome.txt"]);
});

test("the API answers with a status", () => {
  const { app, id } = start();
  assert.equal(app.api.handle({ method: "PUT", userId: id, path: "/files/a", body: "x".repeat(101) }).status, 400);
  assert.equal(app.api.handle({ method: "GET", userId: id, path: "/files/a" }).status, 404);
});

test("five uploads in 24 hours", async () => {
  let time = 0;
  const app = createApp({ now: () => time, fetchBytes: async () => "x" });
  const { id } = app.users.signUp("Ada");
  app.form.submit(id, ["a", "b", "c", "d"].map((name) => ({ name, bytes: "" })));
  assert.throws(() => app.form.submit(id, [{ name: "e", bytes: "" }, { name: "f", bytes: "" }]), { code: "too_many" });
  const both = await Promise.allSettled(["g", "h"].map((n) => app.imports.fromUrl(id, `https://example.com/${n}`)));
  assert.deepEqual(both.map((r) => r.status), ["fulfilled", "fulfilled"]);
  const put = () => app.api.handle({ method: "PUT", userId: id, path: "/files/i", body: "" }).status;
  assert.equal(put(), 429);
  time += 24 * 60 * 60 * 1000;
  assert.equal(put(), 200);
});
