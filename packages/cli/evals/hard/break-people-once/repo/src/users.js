const keyOf = (id) => `users/${id}`;

/** A person, or undefined when there is no such account. A merged account gives the one it was merged into. */
export async function getUser(store, id) {
  const user = await store.get(keyOf(id));
  return user?.mergedInto ? getUser(store, user.mergedInto) : user;
}

export async function saveUser(store, user) {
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
  await store.delete(keyOf(id));
}
