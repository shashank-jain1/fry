import assert from "node:assert/strict";
import { test } from "node:test";
import { commentsPage } from "../src/comments.js";
import { profilePage } from "../src/profile.js";
import { viewerOf } from "../src/session.js";
import { Store } from "../src/store.js";
import { blockUser, deleteUser, saveUser } from "../src/users.js";

async function filled() {
  const store = new Store();
  await saveUser(store, { id: "u1", name: "Ada", email: "ada@example.com", picture: "ada.png", joined: "2019-04-02" });
  await saveUser(store, { id: "u2", name: "Ben", email: "ben@example.com", picture: "ben.png", joined: "2021-11-30", role: "moderator" });
  await store.put("comments/a1/01", { id: "01", author: "u1", time: 1, text: "First!" });
  await store.put("comments/a1/02", { id: "02", author: "u2", time: 2, text: "Hello @[u1], and @[u9].", replyTo: "01" });
  return store;
}
const article = { id: "a1", author: "u1" };

test("comments with their authors, replies and mentions", async () => {
  const store = await filled();
  assert.deepEqual(await commentsPage(store, article, undefined), {
    article: "a1",
    count: 2,
    comments: [
      {
        id: "01",
        time: 1,
        text: "First!",
        author: { id: "u1", name: "Ada", picture: "ada.png", badge: "Author of this article" },
        canEdit: false,
        replies: [{ id: "02", time: 2, text: "Hello @Ada, and @someone.", author: { id: "u2", name: "Ben", picture: "ben.png", badge: "Moderator" }, canEdit: false, replies: [] }],
      },
    ],
  });
});

test("an anonymous comment has no author for readers", async () => {
  const store = await filled();
  await store.put("comments/a2/01", { id: "01", author: "u1", time: 1, text: "Psst", anonymous: true });
  const read = await commentsPage(store, { id: "a2" }, undefined);
  assert.deepEqual(read.comments[0].author, { name: "Anonymous" });
  const moderated = await commentsPage(store, { id: "a2" }, await viewerOf(store, { user: "u2" }));
  assert.equal(moderated.comments[0].author.name, "Ada (anonymous)");
});

test("the author of a comment can edit it", async () => {
  const store = await filled();
  const { comments } = await commentsPage(store, article, await viewerOf(store, { user: "u1" }));
  assert.equal(comments[0].canEdit, true);
  assert.equal(comments[0].replies[0].canEdit, false);
});

test("blocked and deleted people are not signed in", async () => {
  const store = await filled();
  await blockUser(store, "u1", "spam");
  await deleteUser(store, "u2");
  assert.equal(await viewerOf(store, { user: "u1" }), undefined);
  assert.equal(await viewerOf(store, { user: "u2" }), undefined);
});

test("a profile shows the address only to its owner", async () => {
  const store = await filled();
  assert.equal((await profilePage(store, "u1", undefined)).email, undefined);
  assert.equal((await profilePage(store, "u1", { id: "u1" })).email, "ada@example.com");
});
