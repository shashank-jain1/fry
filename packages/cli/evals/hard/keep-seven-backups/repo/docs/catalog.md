# The catalog

`catalog.json` is a list. An entry is added when a backup starts and changed when it ends. Backups run side by
side, so the entries are in no useful order.

| | |
|---|---|
| `id` | also the name of the file |
| `database` | which database it is of |
| `startedAt` | in UTC, `2026-03-01T02:00:00Z` |
| `state` | `running`, `complete` or `failed` |
| `base` | only on incremental backups: the id of the backup that this one holds the changes to |
| `hold` | `true` when legal or an engineer needs exactly this one. Whoever set it takes it off again |

The large databases (`orders`) get a full backup once in a while and incremental ones in between, the others a full
one each time. `archive` is only backed up once a week.
