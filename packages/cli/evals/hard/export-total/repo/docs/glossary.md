# Glossary

The same word meant different things to sales, support and bookkeeping. Since the audit in 2025 these
are the meanings, in code, files and reports. Where an older text says something else, the text is wrong.

**Document**: an invoice or a credit note. Its state is `draft`, `issued`, `paid` or `void`.

**Billed**: a document counts as billed when it is `issued` or `paid`. Drafts and void documents never count.

**Net**: the sum of the lines, without tax. **Net of a customer**: of their billed invoices. Credit notes are not in it,
they have a column of their own.

**Tax**: worked out and rounded for each document, not for each line and not for the sum.

**Credit note**: a document of type `credit`. Its lines have positive amounts, and it takes them back, with their tax.

**Total of a customer**: what the customer has to pay for the month in the end: billed invoices with tax, less billed
credit notes with tax. It can be negative. Whether something was paid already makes no difference.

**Goods value**: what sales used to call "total". The same as net.
