import { getUser } from "./users.js";

/** The public page of a person, or undefined. They see their own e-mail address there, others do not. */
export async function profilePage(store, id, viewer) {
  const user = await getUser(store, id);
  if (!user) return undefined;
  if (viewer?.id !== user.id) delete user.email;
  delete user.blocked;
  user.since = user.joined.slice(0, 4);
  return user;
}
