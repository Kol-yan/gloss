// Shared timing for the check-memory watch (D-plan 5.7 G4): the router owns
// the only read cycle, tabs heartbeat as a watchdog locked to that schedule.
export const EXTENSION_DECISIONS_READ_MS = 8_000;
export const DECISIONS_WATCH_GRACE_MS = 500;
export const DECISIONS_DELIVERY_BUDGET_MS = 1_500;
export const DECISIONS_POLL_MS = 10_000;
export const WATCH_EXPIRY_MS = 2 * EXTENSION_DECISIONS_READ_MS + DECISIONS_WATCH_GRACE_MS;
export const WATCH_SESSION_KEY = "check-memory-watch";

export function nextReadAtFor(readAt) {
  return readAt + EXTENSION_DECISIONS_READ_MS;
}

/** Fixed repeat times counted from the scheduled read s, never from a reply. */
export function repeatTimeAfter(scheduledReadAt, at) {
  let t = scheduledReadAt + DECISIONS_WATCH_GRACE_MS;
  while (t <= at) t += DECISIONS_WATCH_GRACE_MS;
  return t;
}

export function isValidRevisionState(value) {
  return value && Number.isSafeInteger(value.textEpoch) && value.textEpoch >= 0
    && Number.isSafeInteger(value.decisionsRevision) && value.decisionsRevision >= 0
    && typeof value.settingsRevision === "string" && value.settingsRevision.length <= 64;
}
