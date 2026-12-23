const keyOf = (id) => `users/${id}`;

const known = new WeakMap();

/** A person, or undefined when there is no such account. A merged account gives the one it was merged into. */
export async function getUser(store, id) {
  if (!known.has(store)) known.set(store, new Map());
  const people = known.get(store);
  if (!people.has(id)) people.set(id, store.get(keyOf(id)));
  const user = await people.get(id);
  return user?.mergedInto ? getUser(store, user.mergedInto) : structuredClone(user);
}

export async function saveUser(store, user) {
  known.get(store)?.delete(user.id);
  await store.put(keyOf(user.id), user);
}

export async function renameUser(store, id, name) {
  const user = await getUser(store, id);
  if (!user) throw new Error(`there is no user ${id}`);
  await saveUser(store, { ...user, name });
}

export async function blockUser(store, id, reason) {
  const user = await getUser(store, id);
  if (!user) throw new Error(`there is no user ${id}`);
  await saveUser(store, { ...user, blocked: reason });
}

export async function deleteUser(store, id) {
  known.get(store)?.delete(id);
  await store.delete(keyOf(id));
}
