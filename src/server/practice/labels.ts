// Human labels for dates, computed on the person's own calendar.
import { dayIn } from "../learning/day";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayNumber(date: Date): number {
  return Date.parse(`${dayIn(date)}T00:00:00.000Z`) / 86_400_000;
}

// For something that already happened: "Today", "Yesterday", "3 Nov" or, in
// another year, "3 Nov 2025".
export function dayLabel(date: Date, now: Date): string {
  // An unreadable stored date must not fail the whole list.
  if (Number.isNaN(date.getTime())) return "Unknown date";
  const days = dayNumber(now) - dayNumber(date);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const [year, month, day] = dayIn(date).split("-").map(Number);
  const base = `${day} ${MONTHS[month! - 1]}`;
  return year === Number(dayIn(now).slice(0, 4)) ? base : `${base} ${year}`;
}

// A return this close is imminent however the calendar date falls: a miss
// (+10 minutes) or a cap that resets at midnight must never be promised for
// tomorrow and then be available minutes later.
export const RETURN_IMMINENT_MS = 60 * 60 * 1000;

// For the next practice: "Now" once due, then "Today", "Tomorrow", "In 3 days".
export function nextPracticeLabel(date: Date, now: Date): string {
  if (date.getTime() <= now.getTime()) return "Now";
  if (date.getTime() - now.getTime() <= RETURN_IMMINENT_MS) return "Today";
  const days = dayNumber(date) - dayNumber(now);
  if (days === 0) return "Today";
  if (days === 1) return "Tomorrow";
  return `In ${days} days`;
}
