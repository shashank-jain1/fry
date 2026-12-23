# dropbin

People put files here and share them.

```js
const app = createApp({ now: () => Date.now(), fetchBytes });
const user = app.users.signUp("Ada");
app.form.submit(user.id, [{ name: "a.txt", bytes: "hello" }]); // the web page, one or more files
app.api.handle({ method: "PUT", userId: user.id, path: "/files/b.txt", body: "hi" }); // scripts
await app.imports.fromUrl(user.id, "https://example.com/c.txt");
```

`now` gives milliseconds since 1970, `fetchBytes(url)` a promise of what is there.
What people may do and how much of it: [docs/limits.md](docs/limits.md).
