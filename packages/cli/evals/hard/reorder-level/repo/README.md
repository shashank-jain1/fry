# stockroom

What we have, how much of it, and where. One store for each device; devices sync with each other.

```js
const store = createStore();
const item = store.add({ name: "Screws 4x40", quantity: 200, location: "A3", supplier: "Bolt & Co" });
store.update(item.id, { quantity: 180, supplier: null });
```

- [docs/fields.md](docs/fields.md): the fields of an item
- [docs/files.md](docs/files.md): the save file and CSV
- `store.history(id)`: what was changed; `store.undo(id)`: takes back the last change
- `store.copy(id)`: a new item like this one, with quantity 0
- `sync(base, mine, theirs)`: puts together what two devices did
