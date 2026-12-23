import { upcoming } from "./upcoming.js";

/** What is due from now on, for all reminders together, the earliest first. */
export function agenda(reminders, count) {
  return reminders
    .flatMap((r) => upcoming(r, count).map((day) => ({ day, title: r.title })))
    .sort((a, b) => a.day.localeCompare(b.day) || a.title.localeCompare(b.title))
    .slice(0, count);
}
