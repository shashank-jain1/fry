import { commentsPage } from "../src/comments.js";
import { importPeople } from "../src/import.js";
import { profilePage } from "../src/profile.js";
import { viewerOf } from "../src/session.js";
import { Store } from "../src/store.js";
import { blockUser, deleteUser, getUser, renameUser, saveUser } from "../src/users.js";

const fail = (why) => {
  console.error(why);
  process.exit(1);
};
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sorted(v[k])])) : v);

const backend = new Map();
const store = new Store(backend);
/** Another process. */
const other = new Store(backend);
const reads = new Map();
let requests = 0;
const get = store.get;
store.get = function (key) {
  reads.set(key, (reads.get(key) ?? 0) + 1);
  return get.call(this, key);
};
const trip = store.trip;
store.trip = function () {
  requests++;
  return trip.call(this);
};

const PEOPLE = 12;
for (let i = 1; i <= PEOPLE; i++) {
  await saveUser(other, { id: `u${i}`, name: `Name ${i}`, email: `${i}@example.com`, picture: `${i}.png`, joined: "2020-01-01", ...(i === 3 ? { role: "moderator" } : {}), ...(i === 4 ? { blocked: "spam" } : {}) });
}
await other.put("users/old", { id: "old", mergedInto: "u5" });
const N = 300;
const pad = (n) => String(n).padStart(4, "0");
const comments = [];
for (let i = 0; i < N; i++) {
  const author = i % 41 === 0 ? "gone" : i % 23 === 0 ? "old" : `u${(i * 7) % PEOPLE + 1}`;
  const c = { id: pad(i), author, time: i, text: i % 3 ? `Text ${i}` : `Hi @[u${(i % PEOPLE) + 1}] and @[old], @[gone] @[u${(i % PEOPLE) + 1}]`, ...(i % 5 === 2 ? { anonymous: true } : {}), ...(i % 4 === 3 ? { replyTo: pad(i - 1) } : i % 4 === 2 ? { replyTo: pad(i - 2) } : {}) };
  comments.push(c);
  await other.put(`comments/a1/${c.id}`, c);
}
const article = { id: "a1", author: "u2" };

/** What the page has to be, straight from the backend. */
function expected(viewer) {
  const user = (id) => {
    const u = backend.has(`users/${id}`) ? JSON.parse(backend.get(`users/${id}`)) : undefined;
    return u?.mergedInto ? user(u.mergedInto) : u;
  };
  const author = (c) => {
    if (c.anonymous && !viewer?.moderator) return { name: "Anonymous" };
    const u = user(c.author) ?? { name: "Deleted user" };
    const badge = u.id === article.author ? "Author of this article" : u.role === "moderator" ? "Moderator" : undefined;
    return { id: u.id, name: c.anonymous ? `${u.name} (anonymous)` : u.name, picture: u.picture, badge };
  };
  const show = (c) => ({
    id: c.id,
    time: c.time,
    text: c.text.replace(/@\[([\w-]+)\]/g, (_, id) => (user(id) ? `@${user(id).name}` : "@someone")),
    author: author(c),
    canEdit: viewer !== undefined && viewer.id === c.author,
    replies: comments.filter((r) => r.replyTo === c.id).map(show),
  });
  return { article: "a1", count: N, comments: comments.filter((c) => !c.replyTo).map(show) };
}
function firstDifference(a, b) {
  const flat = (list) => list.flatMap((c) => [c, ...flat(c.replies ?? [])]);
  const [x, y] = [flat(a.comments ?? []), flat(b.comments)];
  const i = y.findIndex((c, k) => !same({ ...c, replies: 0 }, { ...x[k], replies: 0 }));
  return i < 0 ? "the page is put together differently" : `comment ${y[i].id} is ${JSON.stringify({ ...x[i], replies: undefined })}, not ${JSON.stringify({ ...y[i], replies: undefined })}`;
}
async function page(when, viewer) {
  reads.clear();
  requests = 0;
  const got = await commentsPage(store, article, viewer);
  const most = [...reads].sort((a, b) => b[1] - a[1])[0];
  if (most?.[1] > 1) fail(`${when}: ${most[0]} is asked for ${most[1]} times for one page`);
  if (requests > PEOPLE + 10) fail(`${when}: one page takes ${requests} requests to the store`);
  const want = expected(viewer);
  if (!same(got, want)) fail(`${when}: ${firstDifference(got, want)}`);
}

await page("for a reader", undefined);
await page("for a moderator", { id: "u3", name: "Name 3", moderator: true });
await page("for an author", { id: "u8", name: "Name 8", moderator: false });

// Another process changes people: the next request knows.
if (!(await viewerOf(store, { user: "u8" }))) fail("someone who is not blocked is not signed in");
await blockUser(other, "u8", "spam");
if (await viewerOf(store, { user: "u8" })) fail("someone who was blocked by another process is still signed in");
await renameUser(other, "u2", "New name");
await page("after a new name was written by another process", undefined);
await importPeople(other, [{ id: "u6", name: "Imported" }, { id: "u7", closed: true }, { id: "gone", name: "Back again", joined: "2024-01-01" }]);
await page("after the import", undefined);
if ((await profilePage(store, "u6", undefined))?.name !== "Imported") fail("a profile shows the name from before the import");
await saveUser(store, { ...(await getUser(store, "u9")), name: "Own change" });
await deleteUser(store, "u10");
await page("after this process changed people itself", undefined);

// Pages made at the same time, and a person's own copy.
const both = await Promise.all([commentsPage(store, article, undefined), commentsPage(store, article, { id: "u3", moderator: true })]);
if (!same(both[0], expected(undefined)) || !same(both[1], expected({ id: "u3", moderator: true }))) fail("two pages made at the same time mix up what their readers may see");
const [one, two] = [await getUser(store, "u1"), await getUser(store, "u1")];
one.name = "changed by a caller";
if (two.name !== "Name 1" || (await getUser(store, "u1")).name !== "Name 1") fail("getUser gives two callers the same object");
if ((await profilePage(store, "u1", undefined)).email || (await profilePage(store, "u1", { id: "u1" })).email !== "1@example.com") fail("a profile shows the wrong people the e-mail address");
