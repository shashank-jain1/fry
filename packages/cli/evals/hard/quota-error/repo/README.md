# shelf

A small object store: accounts put, get and delete objects, over HTTP, from the command line,
or in the background with an upload queue.

- `src/store.js`: what is stored, and for whom
- `src/http.js`: the server, `src/client.js`: the library that talks to it
- `src/cli.js`: the command line, on top of the client
- `src/queue.js`: uploads in the background, on top of the client
- `src/monitor.js`: counts errors and wakes up whoever is on call
- [docs/errors.md](docs/errors.md): every error, for our users
