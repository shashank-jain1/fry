# settlement-report

Reads the settlement files that the card processor sends every night and prints one line for each merchant.

```
node src/cli.js samples/2024-03-04.txt
```

A file starts with a header line (`H`) and has one line for each sale (`S`) and refund (`R`). The fields are described in `src/parse.js`.

The last line (`T`) holds the processor's own totals for the file, in cents: number of records, sales, refunds, fees, payout. That payout is the amount that arrives in the bank account the next morning.
