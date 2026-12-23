# Fields of an item

| Field | | |
|---|---|---|
| `id` | given by the store | never changes |
| `name` | text, not empty | |
| `quantity` | whole number, 0 or more | 0 if not given |
| `location` | text, optional | |
| `supplier` | text, optional | |
| `reorderAt` | whole number, 0 or more, optional | at or below it, the item is in `store.low()` |
