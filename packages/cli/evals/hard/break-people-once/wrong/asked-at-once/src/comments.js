import { withNames } from "./mentions.js";
import { userReader } from "./users.js";

/**
 * The comments under an article, oldest first, each with its replies, for someone who reads them.
 * `viewer` is what `viewerOf` gives.
 */
export async function commentsPage(store, article, viewer) {
  const all = await store.list(`comments/${article.id}/`);
  const people = userReader(store);
  const threads = await Promise.all(all.filter((c) => !c.replyTo).map((c) => thread(people, c, all, article, viewer)));
  return { article: article.id, count: all.length, comments: threads };
}

async function thread(people, comment, all, article, viewer) {
  const [shown, replies] = await Promise.all([
    show(people, comment, article, viewer),
    Promise.all(all.filter((c) => c.replyTo === comment.id).map((c) => thread(people, c, all, article, viewer))),
  ]);
  return { ...shown, replies };
}

async function show(people, comment, article, viewer) {
  const mine = viewer !== undefined && viewer.id === comment.author;
  return {
    id: comment.id,
    time: comment.time,
    text: await withNames(people, comment.text),
    author: await authorOf(people, comment, article, viewer),
    canEdit: mine,
  };
}

/** The author as the reader may see them. */
async function authorOf(people, comment, article, viewer) {
  const author = (await people(comment.author)) ?? { name: "Deleted user" };
  delete author.email;
  delete author.blocked;
  delete author.joined;
  if (comment.anonymous) {
    if (viewer?.moderator) author.name += " (anonymous)";
    else return { name: "Anonymous" };
  }
  if (article.author === author.id) author.badge = "Author of this article";
  else if (author.role === "moderator") author.badge = "Moderator";
  delete author.role;
  return author;
}
