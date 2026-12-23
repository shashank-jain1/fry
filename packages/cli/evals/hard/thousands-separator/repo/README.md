# receivables

What our customers owe us, from the open invoices.

| File | What it does |
|---|---|
| `src/statement.js` | The monthly statement of a customer, as text |
| `src/reminder.js` | The letter for an invoice that is overdue |
| `src/ledger.js` | The CSV file for the accounting program |
| `src/bank.js` | Finds the invoice that a payment in the bank's list belongs to |
| `src/rates.js` | Foreign currencies to euro, with the rates in `data/rates.json` |

Amounts are whole cents everywhere in the code. `data/rates.json` looks like `{ "USD": 0.92 }` and is delivered by the finance team.

Run the tests with `npm test`.
