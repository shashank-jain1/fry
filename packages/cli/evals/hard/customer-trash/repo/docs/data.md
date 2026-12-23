# The data

`db` has three maps, by id: `customers`, `notes` and `orders`. The file that `snapshot(db)` writes and
`open(text)` reads has the same three, as lists.

- **customers** `{ id, name, email, tags, newsletter }`. The e-mail address is unique, whatever its case.
- **notes** `{ id, customerId, text }`. What we know about a customer. They go with the customer.
- **orders** `{ id, customerId, cents, paid, createdAt }`. We must keep them for ten years, also when the customer
  is deleted. They then show "deleted customer".

Errors are `AppError`s with a `code`: `not_found`, `email_taken`, `invalid`.
