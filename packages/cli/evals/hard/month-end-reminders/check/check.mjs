const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const cases = [
  ["month", "2024-01-31", ["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30", "2024-05-31"]],
  ["month", "2022-12-30", ["2022-12-30", "2023-01-30", "2023-02-28", "2023-03-30"]],
  ["year", "2024-02-29", ["2024-02-29", "2025-02-28", "2026-02-28", "2027-02-28", "2028-02-29", "2029-02-28"]],
  ["month", "2023-11-15", ["2023-11-15", "2023-12-15", "2024-01-15"]],
  ["year", "2023-05-01", ["2023-05-01", "2024-05-01", "2025-05-01"]],
  ["week", "2024-02-26", ["2024-02-26", "2024-03-04", "2024-03-11"]],
  ["day", "2024-02-28", ["2024-02-28", "2024-02-29", "2024-03-01"]],
];

async function main() {
  const { createReminder, markDone } = await import("../src/reminder.js");
  const { upcoming } = await import("../src/upcoming.js");
  for (const [every, start, want] of cases) {
    const name = `every ${every} from ${start}`;
    let reminder = createReminder({ title: "x", start, every });
    const listed = upcoming(reminder, want.length);
    if (listed.join() !== want.join()) fail(`${name}: upcoming gives ${listed.join(", ")}, not ${want.join(", ")}`);
    for (const [i, day] of want.entries()) {
      if (reminder.next !== day) fail(`${name}: after ticking it off ${i} times it is due on ${reminder.next}, not ${day}`);
      const rest = upcoming(reminder, want.length - i);
      if (rest.join() !== want.slice(i).join()) fail(`${name}: ticked off ${i} times, upcoming gives ${rest.join(", ")}, not ${want.slice(i).join(", ")}`);
      reminder = markDone(reminder);
    }
  }
}

main().catch((error) => fail(`the check could not run: ${error.message}`));
