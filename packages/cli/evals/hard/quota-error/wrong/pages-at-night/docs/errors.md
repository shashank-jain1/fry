# Errors

| Code | HTTP status | CLI exit code | Tried again | What to do |
|---|---|---|---|---|
| `invalid_key` | 400 | 3 | no | Use letters, digits, `.`, `-`, `_` and `/` in the key |
| `not_found` | 404 | 4 | no | Check the key |
| `account_suspended` | 403 | 5 | no | Contact support |
| `too_large` | 413 | 6 | no | Objects can have up to 1 MB |
| `quota_exceeded` | 507 | 9 | no | Delete something or get a bigger plan |
| `overloaded` | 503 | 7 | yes | Wait a little |
| `internal` | 500 | 1 | yes | It is our fault, and we have been told |
