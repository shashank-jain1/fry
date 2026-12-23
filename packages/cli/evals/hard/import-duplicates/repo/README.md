# addressbook

```js
const book = createBook({ now: () => Date.now() });
book.add({ name: "Ada Lovelace", emails: ["ada@example.com"], tags: ["math"] });
importCsv(book, "name,email,email2,phone,company,tags\nAda,ada@example.com,,555-1,,\n");
syncWithPhone(book, contactsFromThePhone);
```

A contact is `{ id, name, emails, phone, company, tags, updatedAt }`. What is not known is `""` or `[]`.
`updatedAt` is when the contact was last changed.

`importCsv` gives `{ added }`, the number of new contacts. In the file, tags are separated by spaces.

Why things are as they are: [docs/decisions](docs/decisions).
