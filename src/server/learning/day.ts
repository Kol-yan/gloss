// The learning day: a calendar day that starts at the person's own midnight.
// Quotas and money keep the UTC day (see budget/index.ts).
//
// The server runs on the person's computer, so its time zone is theirs. A
// self-hosted server uses its own zone, or the one set in TZ.
import { readlinkSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

const HOUR_MS = 60 * 60 * 1000;

function isTimeZone(value: string): boolean {
  try {
    formatter(value);
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (!found) {
    found = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    formatters.set(zone, found);
  }
  return found;
}

// The runtime remembers the zone it started with, so the system link is read
// each time: a laptop changes its zone while the server keeps running.
export function learnerTimeZone(): string {
  const fromEnv = process.env.TZ?.replace(/^:/, "");
  if (fromEnv && isTimeZone(fromEnv)) return fromEnv;
  try {
    const linked = readlinkSync("/etc/localtime").split("/zoneinfo/")[1];
    if (linked && isTimeZone(linked)) return linked;
  } catch { /* Not a link on this system. */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function dayIn(at: Date, zone: string = learnerTimeZone()): string {
  return formatter(zone).format(at);
}

// Calendar arithmetic on a day key; no clock and no zone.
export function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const starts = new Map<string, number>();

// The first moment of a day. Searching for it, instead of adding an offset,
// stays right when the clock changes, also where midnight itself is skipped.
export function dayStart(day: string, zone: string = learnerTimeZone()): Date {
  const key = `${zone} ${day}`;
  const known = starts.get(key);
  if (known !== undefined) return new Date(known);
  const utc = Date.parse(`${day}T00:00:00.000Z`);
  if (!Number.isFinite(utc)) throw new RangeError("Not a calendar day");
  let before = utc - 15 * HOUR_MS;
  let within = utc + 15 * HOUR_MS;
  while (within - before > 1) {
    const middle = Math.floor((before + within) / 2);
    if (dayIn(new Date(middle), zone) < day) before = middle;
    else within = middle;
  }
  if (starts.size > 500) starts.clear();
  starts.set(key, within);
  return new Date(within);
}

export interface LearningDay {
  day: string;
  // [start, end) of this day for this person.
  start: Date;
  end: Date;
  zone: string;
}

// The day the person is in now. In one zone it is the calendar day. After a
// move the day never goes back: a day already begun lasts until the next
// midnight in the new zone, so its words and limits are neither given twice nor
// lost. Travelling the other way, the new day begins at the moment it is first
// seen, so nothing done before counts in both.
export function learningDay(db: DatabaseSync, learnerId: string, now: Date): LearningDay {
  const zone = learnerTimeZone();
  const local = dayIn(now, zone);
  const row = db.prepare("SELECT day, started_at, time_zone FROM learner_days WHERE learner_id = ?")
    .get(learnerId) as { day: string; started_at: string; time_zone: string } | undefined;
  const result = (day: string, start: Date): LearningDay => ({ day, start, end: dayStart(shiftDay(day, 1), zone), zone });
  const begin = (start: Date): LearningDay => {
    db.prepare(`INSERT INTO learner_days (learner_id, day, started_at, time_zone)
      SELECT id, ?, ?, ? FROM learners WHERE id = ?
      ON CONFLICT (learner_id) DO UPDATE SET day = excluded.day, started_at = excluded.started_at, time_zone = excluded.time_zone`)
      .run(local, start.toISOString(), zone, learnerId);
    return result(local, start);
  };

  const midnight = dayStart(local, zone);
  if (!row) return begin(midnight);
  if (local === row.day) return result(local, new Date(row.started_at));
  if (row.time_zone === zone) {
    // An earlier day here is a clock set back; it must not become the latest day.
    return local > row.day ? begin(midnight) : result(local, midnight);
  }
  if (local > row.day) {
    const previousEnd = dayStart(shiftDay(row.day, 1), row.time_zone).getTime();
    return begin(new Date(Math.min(now.getTime(), Math.max(midnight.getTime(), previousEnd))));
  }
  if (row.day === shiftDay(local, 1)) return result(row.day, new Date(row.started_at));
  return begin(midnight);
}
