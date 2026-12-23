# csv-view

Shows a CSV file as a table in the terminal.

```
$ csv-view people.csv --sort name
city   | name
-------+------
Berlin | Ada
東京   | Kenji
```

## Tables

`renderTable(header, rows)` returns the table as text.

- Every line of a table is equally wide in the terminal, spaces at the end included.
- Cells can hold any text. Chinese, Japanese and Korean characters and emoji take two columns in a terminal, accents that are characters of their own take none.
- Cells can hold colour codes (`\x1b[31m` … `\x1b[0m`). They are printed as they are and take no columns. The colour of one cell never runs on into the next.

## Development

`npm test` runs the tests. There is nothing to install.
