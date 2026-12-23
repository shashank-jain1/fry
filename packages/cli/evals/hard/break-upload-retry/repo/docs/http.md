# When a request is made again

| Answer | What it means | Made again |
|---|---|---|
| 429 | Too many requests. It was turned away, nothing was done | Always |
| Other 4xx | The request is wrong | Never |
| 5xx | Something broke on the way. It may have been done or not | Only when doing it twice is the same as doing it once |

The last line has cost us money before. The payment provider and the text message gateway both do what they are asked
and *then* may answer 503. Neither can tell a repeated request from a new one, so a customer pays twice or gets two
messages. After a 5xx those requests fail, and the evening's reconciliation finds out what happened.

We try four times at most, and wait one second, then two, then four, or as long as the answer's `Retry-After` says.
