# nightkeep

Backups of our databases, in one folder: a `catalog.json` that lists them, and one `<id>.dump` for each.

    node src/cli.js list /backups
    node src/cli.js restore /backups <id> > restored.txt
    node src/cli.js prune /backups

- [docs/catalog.md](docs/catalog.md): what the catalog says about a backup
- [docs/restoring.md](docs/restoring.md): what we promise, and how to get data back

The program that makes the backups lives in another repository, and writes to the same folder.
