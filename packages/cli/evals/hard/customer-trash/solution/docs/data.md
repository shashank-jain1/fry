# The data

`db` has four maps, by id: `customers`, `notes`, `orders` and `trash`. The file that `snapshot(db)` writes and
`open(text)` reads has the same four, as lists. Older files have no `trash`.

- **customers** `{ id, name, email, tags, newsletter }`. The e-mail address is unique, whatever its case.
- **notes** `{ id, customerId, text }`. What we know about a customer. They go with the customer.
- **orders** `{ id, customerId, cents, paid, createdAt }`. We must keep them for ten years, also when the customer
  is deleted. They then show "deleted customer".
- **trash** `{ id, customer, notes }`. Deleted customers, for `customers.restore(id)`. Only `src/customers.js` looks here.

Errors are `AppError`s with a `code`: `not_found`, `email_taken`, `invalid`.
