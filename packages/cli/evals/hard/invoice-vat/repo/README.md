# invoices

Works out the amounts of an invoice and prints it.

```js
import { invoice } from "./src/invoice.js";

invoice([{ text: "Paper, A4", quantity: 10, unitCents: 449, discountPercent: 5, vatPercent: 20 }]);
// { lines: [{ text, netCents, vatCents }], netCents, vatCents, totalCents }
```

All amounts are whole cents. How they are worked out is in [docs/invoices.md](docs/invoices.md). Run the tests with `npm test`.
