import { getUser } from "./users.js";

/** Who makes this request, or undefined when nobody is signed in. Called at the beginning of each request. */
export async function viewerOf(store, session) {
  if (!session) return undefined;
  const user = await getUser(store, session.user);
  if (!user || user.blocked) return undefined;
  return { id: user.id, name: user.name, moderator: user.role === "moderator" };
}
