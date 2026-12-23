# What we send

Amounts are whole cents inside. They are written with two decimals and a point, whatever the currency.

| Document | Made by | Goes to |
|---|---|---|
| Invoice | `templates/invoice.txt` | The customer, as a PDF |
| Payment code on the invoice | the lines between `[code]` and `[/code]` in `templates/invoice.txt` | The PDF maker turns them into a QR code. The customer's banking app reads it |
| Reminder | `templates/reminder.txt` | The customer, by mail |
| Subject of both mails | `subjectOf` in `src/documents.js` | The customer |
| Payout order | `templates/payout.xml` | Our bank, to pay back customers |
| Ledger | `src/ledger.js` | The accountant's program. We read it back too, to check it |

## Forms that are not ours to change

- **Payment code** (EPC069-12). Line 8 is the amount: `EUR`, then the digits with a point before the cents and nothing
  else, such as `EUR1234.50`. An app that finds anything else shows "not a valid code", or an amount that is wrong.
- **Payout order** (ISO 20022). `InstdAmt` holds digits and one point. The bank refuses the whole file otherwise.
- **Ledger**. Fields are separated by commas and are never quoted, since the accountant's program knows no quotes. An
  amount that is owed to the customer begins with a minus sign.
