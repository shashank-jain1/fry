# Schedules

A schedule is a five-field cron expression, a phrase such as "every weekday at 9am", or one moment such as
"tomorrow at 18:00". Times are wall-clock times in the job's own time zone.

## When the clocks change

Twice a year many zones skip some wall-clock time or have it twice. How much, and at which hour, differs from
zone to zone: mostly one hour, but half an hour on Lord Howe Island, and at midnight in Chile.

| | Recurring job (cron, "every …") | One moment ("tomorrow at 02:30", "2027-03-14 at 02:30") |
|---|---|---|
| The time does not exist that day | That run is skipped; the next one is the next time that exists | It runs the same distance past the jump: with an hour skipped at 02:00, 02:30 becomes 03:30 |
| The time happens twice that day | It runs once, the first time | It runs the first time |

A job that runs many times a day follows the same rule for each of its times: "every 15 minutes" runs at 02:00,
02:15, 02:30 and 02:45 the first time those come by, then again at 03:00.
