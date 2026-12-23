export function createUsers(files) {
  const users = new Map();
  return {
    signUp(name) {
      const user = { id: users.size + 1, name };
      users.set(user.id, user);
      files.add(user.id, { name: "Welcome.txt", bytes: `Hello ${name}, put your files here.` }, "welcome");
      return user;
    },
    /** The picture is kept with the user's files, so that they can take it along. */
    setPicture: (id, bytes) => files.add(id, { name: "me.png", bytes }, "picture"),
  };
}
