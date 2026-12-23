# Files

## Save file

`serialize(store)` gives the text, `deserialize(text)` a store with the same items and their
history. A field that is not set is left out of the file. Files of older versions, which
do not have the newer fields, can be opened.

## CSV

`toCsv(items)` and `fromCsv(text)`. The first line names the columns; when reading they may be in any
order, and a column that is not there means "not set". An empty cell also means "not set".
`fromCsv` gives what `store.add` takes.
