/**
 * Session-scoped cache for hint blocks the learner has already revealed.
 *
 * The cache only mirrors text returned by the server. It never derives,
 * prefetches or stores answer or task-target data, and it always stays
 * best-effort so a disabled or full storage area cannot break practice.
 */

export type PracticeHintLevel = 1 | 2 | 3;

export type PracticeHintEntry = {
  readonly level: PracticeHintLevel;
  readonly text: string;
};

export type PracticeHintCandidate = {
  readonly level: number;
  readonly text: string;
};

/** Minimal slice of the Web Storage API needed by this adapter. */
export interface PracticeHintStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const PRACTICE_HINT_TEXT_MAX_LENGTH = 200;

const STORAGE_PREFIX = "gloss.practice-hints";
const STORAGE_VERSION = 1;
const MAX_IDENTIFIER_LENGTH = 200;

type StoredExercise = { exerciseId: string; hints: PracticeHintEntry[] };
type StoredSession = { version: typeof STORAGE_VERSION; exercises: StoredExercise[] };

const EMPTY_HINTS: readonly PracticeHintEntry[] = [];

function storageOrDefault(storage?: PracticeHintStorage | null): PracticeHintStorage | null {
  if (storage !== undefined) return storage;
  try {
    const candidate = globalThis.sessionStorage as PracticeHintStorage | undefined;
    return candidate ?? null;
  } catch {
    return null;
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHintLevel(value: unknown): value is PracticeHintLevel {
  return value === 1 || value === 2 || value === 3;
}

function toEntry(value: unknown): PracticeHintEntry | null {
  if (!isRecord(value) || !isHintLevel(value.level) || typeof value.text !== "string") {
    return null;
  }
  if (value.text.trim().length === 0 || value.text.length > PRACTICE_HINT_TEXT_MAX_LENGTH) {
    return null;
  }
  return { level: value.level, text: value.text };
}

/**
 * Parses untrusted stored hints. Returns null when the whole payload is not a
 * trustworthy ascending, duplicate-free list of at most three hint blocks.
 */
function parseEntries(value: unknown): PracticeHintEntry[] | null {
  if (!Array.isArray(value) || value.length > 3) return null;
  const entries: PracticeHintEntry[] = [];
  let previousLevel = 0;
  for (const item of value) {
    const entry = toEntry(item);
    if (!entry || entry.level <= previousLevel) return null;
    previousLevel = entry.level;
    entries.push(entry);
  }
  return entries;
}

function keyFor(sessionId: string): string {
  return `${STORAGE_PREFIX}:${sessionId}`;
}

function parseSession(raw: string | null): StoredSession | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== STORAGE_VERSION || !Array.isArray(parsed.exercises)) {
    return null;
  }
  const exercises: StoredExercise[] = [];
  for (const item of parsed.exercises) {
    if (!isRecord(item) || !isIdentifier(item.exerciseId)) return null;
    const hints = parseEntries(item.hints);
    if (!hints) return null;
    exercises.push({ exerciseId: item.exerciseId, hints });
  }
  return { version: STORAGE_VERSION, exercises };
}

function readSession(sessionId: string, storage: PracticeHintStorage): StoredSession | null {
  try {
    return parseSession(storage.getItem(keyFor(sessionId)));
  } catch {
    return null;
  }
}

function writeSession(sessionId: string, session: StoredSession, storage: PracticeHintStorage): void {
  try {
    if (session.exercises.length === 0) {
      storage.removeItem(keyFor(sessionId));
    } else {
      storage.setItem(keyFor(sessionId), JSON.stringify(session));
    }
  } catch {
    // A failing write leaves the previous cache untouched.
  }
}

function hintsFor(session: StoredSession | null, exerciseId: string): PracticeHintEntry[] {
  const exercise = session?.exercises.find((item) => item.exerciseId === exerciseId);
  return exercise ? exercise.hints.map((hint) => ({ ...hint })) : [];
}

/** Returns the already revealed hint blocks for one exercise, oldest level first. */
export function readPracticeHints(
  sessionId: string,
  exerciseId: string,
  storage?: PracticeHintStorage | null,
): PracticeHintEntry[] {
  if (!isIdentifier(sessionId) || !isIdentifier(exerciseId)) return EMPTY_HINTS.slice();
  const store = storageOrDefault(storage);
  if (!store) return EMPTY_HINTS.slice();
  return hintsFor(readSession(sessionId, store), exerciseId);
}

/**
 * Stores a hint block exactly as the server returned it. Repeating an already
 * known level is a no-op; an invalid candidate never changes the cache.
 */
export function appendPracticeHint(
  sessionId: string,
  exerciseId: string,
  hint: PracticeHintCandidate,
  storage?: PracticeHintStorage | null,
): PracticeHintEntry[] {
  if (!isIdentifier(sessionId) || !isIdentifier(exerciseId)) return EMPTY_HINTS.slice();
  const store = storageOrDefault(storage);
  if (!store) return EMPTY_HINTS.slice();

  const session = readSession(sessionId, store) ?? { version: STORAGE_VERSION, exercises: [] };
  const existing = session.exercises.find((item) => item.exerciseId === exerciseId);
  const current = existing ? existing.hints : [];

  const entry = toEntry(hint);
  if (!entry) return current.map((item) => ({ ...item }));
  if (current.some((item) => item.level === entry.level)) {
    return current.map((item) => ({ ...item }));
  }

  const hints = [...current, entry].sort((left, right) => left.level - right.level);
  if (existing) {
    existing.hints = hints;
  } else {
    session.exercises.push({ exerciseId, hints });
  }
  writeSession(sessionId, session, store);
  return hints.map((item) => ({ ...item }));
}

/** Removes cached hints for one exercise without touching the other exercises. */
export function clearPracticeExerciseHints(
  sessionId: string,
  exerciseId: string,
  storage?: PracticeHintStorage | null,
): void {
  if (!isIdentifier(sessionId) || !isIdentifier(exerciseId)) return;
  const store = storageOrDefault(storage);
  if (!store) return;

  const session = readSession(sessionId, store);
  if (!session) return;
  const exercises = session.exercises.filter((item) => item.exerciseId !== exerciseId);
  if (exercises.length === session.exercises.length) return;
  writeSession(sessionId, { version: STORAGE_VERSION, exercises }, store);
}

/** Removes every cached hint block for a practice session. */
export function clearPracticeSessionHints(
  sessionId: string,
  storage?: PracticeHintStorage | null,
): void {
  if (!isIdentifier(sessionId)) return;
  const store = storageOrDefault(storage);
  if (!store) return;
  try {
    store.removeItem(keyFor(sessionId));
  } catch {
    // Storage may be disabled between the guard and the removal.
  }
}
