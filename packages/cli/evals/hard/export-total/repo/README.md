# invoicing

    npm run --silent export -- data/invoices.json 2026-03 > march.csv
    npm run --silent ledger -- march.csv

The first command writes one line for each customer who was billed in the month. The second one is what
bookkeeping runs on the result.

- `src/invoice.js`: what an invoice is, and its amounts
- `src/statement.js`: the text that customers get at the end of the month
- `src/export.js`: the monthly export
- `tools/`: scripts of bookkeeping that work on our files. They belong to them, please do not change them without asking
- [docs/glossary.md](docs/glossary.md): what our words mean
