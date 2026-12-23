# frontdesk

Customers, their notes and their orders, for small shops.

```js
const app = createApp({ now: () => Date.now() });
const ada = app.customers.add({ name: "Ada", email: "ada@example.com" });
app.orders.create({ customerId: ada.id, cents: 1250 });
```

Each part of the app is one file in `src/`, and gets the shared `db`. [docs/data.md](docs/data.md) says what is in it.
