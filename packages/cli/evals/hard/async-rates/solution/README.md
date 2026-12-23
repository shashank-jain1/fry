# billfold

Bills in many currencies, looked at in one. Amounts are whole cents. A bill is
`{ id, customer, amount, currency }`.

```js
import { createRates, createReports } from "billfold";

const reports = createReports({ rates: createRates({ EUR: 1, USD: 0.5 }), currency: "EUR" });
await reports.total(bills);
```

`rates` is any object with `get(currency)`, a promise of how many EUR one unit is worth. For a currency it
does not know it fails with an error that has `code: "no_rate"`.

## Reports

Every report gives a promise, and shows amounts in the `currency` the reports were created with.

| | |
|---|---|
| `total(bills)` | The sum, in cents. Each bill is rounded on its own |
| `byCustomer(bills)` | `{ customer: cents }`, customers in the order they first appear |
| `largest(bills, n)` | The `n` bills worth most, largest first. Bills worth the same stay in their order |
| `above(bills, cents)` | The bills worth more than `cents`, in their order |
| `csv(bills)` | One line for each bill, in their order. A bill without a rate has `?` as its value |
| `letter(template, bill)` | The template with `{{field}}`, `{{money field}}` and `{{upper field}}` filled in |

If a rate is missing, a report fails with `no_rate`, only `csv` goes on.

A report asks `rates` **once for each currency** it needs, however many bills there are: the
service will be paid by the call. The next report asks again, rates change.

## Watching

`watch(bus, { reports, limit, notify, log })` calls `notify(text)` for each `bill` event worth more
than `limit`. If a bill cannot be looked at, that goes to `log(text)`, and never stops the program or
the other listeners of the bus.

## Command line

`run(argv, { rates, read, out, err })` is what the `billfold` command does. It gives a promise of the exit code: 0, 1 when a report
failed (the reason is on `err`, and nothing is on `out`), 2 when it was called wrongly.
