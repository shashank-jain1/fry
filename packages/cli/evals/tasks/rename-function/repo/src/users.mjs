const USERS = new Map([[1, { id: 1, name: "Ada" }], [2, { id: 2, name: "Linus" }]]);

/** Look a user up by id; undefined when there is none. */
export function getUsr(id) {
  return USERS.get(id);
}
