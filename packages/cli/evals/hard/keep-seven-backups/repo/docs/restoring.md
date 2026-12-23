# Restoring

What we promised the teams: **each database can be put back to any of its last seven backups**, whatever day that was.
Backups on hold come on top of that, they do not use up one of the seven.

A backup can be restored when it is `complete`. What a `failed` one left behind is of no use to anyone and never was a
backup in the sense of the promise. A `running` one is not one yet: leave it alone, its program is still writing.

`restore` puts an incremental backup together with the one it is based on, and so on down to the full one. If a file on
the way is missing, nothing can be restored.
