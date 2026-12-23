import { advance } from "./dates.js";

/** The next `count` days on which the reminder is due. */
export function upcoming(reminder, count) {
  const days = [];
  let day = reminder.next;
  while (days.length < count) {
    days.push(day);
    day = advance(day, reminder.every, reminder.start);
  }
  return days;
}
