# reminders

Reminders that come back every day, week, month or year.

```js
let rent = createReminder({ title: "Pay the rent", start: "2024-01-15", every: "month" });
upcoming(rent, 3); // ["2024-01-15", "2024-02-15", "2024-03-15"]
rent = markDone(rent); // rent.next is now "2024-02-15"
```

- `start` is the day that the user chose. It never changes.
- `next` is the day on which the reminder is due next. Ticking it off (`markDone`) moves it on by one.
- `upcoming` lists the next days on which it is due, beginning with `next`.

Days are written as `YYYY-MM-DD`, without a time and without a time zone.
