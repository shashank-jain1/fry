import { advance, parseDay } from "./dates.js";

export function createReminder({ title, start, every }) {
  parseDay(start);
  return { title, start, every, next: start, done: 0 };
}

/** Ticks the reminder off: it is due again one step later. */
export function markDone(reminder) {
  return { ...reminder, next: advance(reminder.next, reminder.every, reminder.start), done: reminder.done + 1 };
}
