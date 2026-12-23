const keyOf = (id) => `users/${id}`;

/** A person, or undefined when there is no such account. A merged account gives the one it was merged into. */
export async function getUser(store, id) {
  const user = await store.get(keyOf(id));
  return user?.mergedInto ? getUser(store, user.mergedInto) : user;
}

/**
 * A `getUser` for the length of one request: it asks the store once for each person, also when several
 * ask at the same time. Keep it no longer than that, since others change the store without telling us.
 */
export function userReader(store) {
  const asked = new Map();
  const read = async (id) => {
    if (!asked.has(id)) asked.set(id, await store.get(keyOf(id)));
    return asked.get(id);
  };
  return async function user(id) {
    const found = await read(id);
    // A copy for each caller, as getUser gives.
    return found?.mergedInto ? user(found.mergedInto) : structuredClone(found);
  };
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
