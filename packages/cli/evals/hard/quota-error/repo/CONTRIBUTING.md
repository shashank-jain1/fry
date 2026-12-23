# Contributing

## Errors

Every error that leaves the store has a code from `src/errors.js`. The code is the contract:
statuses, messages and classes hang on it, not the other way round. Two questions decide how
an error is treated:

- **Can it go away by itself?** Then the client and the queue try again. If not, trying again
  only costs time and hides the message from the user.
- **Whose fault is it?** What a user caused, and a user can solve, never wakes up anyone at
  night. What we caused always does.

A user sees a message in their own language, never a bare code. Messages can have
`{placeholders}`, filled from the error's `details`.
