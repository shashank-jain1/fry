# Shop services

What the shop asks of others: payments, text messages, reports and file storage. Everything goes through one HTTP client
(`src/http.js`), which is given `fetch` and `sleep`, so the tests need no network and no waiting.

- [docs/http.md](docs/http.md): when a request is made again
- [docs/storage.md](docs/storage.md): how an upload works
