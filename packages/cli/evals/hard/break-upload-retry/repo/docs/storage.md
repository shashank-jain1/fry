# Uploads

A file goes to the storage in parts:

1. `POST /uploads` begins one and answers its `id`. An upload that was begun and never completed or removed is kept,
   and paid for, for a week. With an `Idempotency-Key` header the storage begins only one upload for the same key,
   however often it is asked, and answers the same `id`.
2. `PUT /uploads/<id>/parts/<n>` stores part `n`, from 1. Storing it again replaces it.
3. `POST /uploads/<id>/complete` puts the parts together. For an upload that is complete already it answers the same.
4. `DELETE /uploads/<id>` removes one that will not be completed.

The storage never answers 429. It answers 502, 503 or 504 while it moves to another machine, which takes a few seconds
and can happen at each step, before or after the step was carried out.

Files can be larger than our memory, so parts are read from the disk while they are sent.
