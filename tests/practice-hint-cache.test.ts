import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PRACTICE_HINT_TEXT_MAX_LENGTH,
  appendPracticeHint,
  clearPracticeExerciseHints,
  clearPracticeSessionHints,
  readPracticeHints,
  type PracticeHintEntry,
  type PracticeHintStorage,
} from "@/lib/practice-hint-cache";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION_ID = "11111111-1111-4111-8111-111111111112";
const EXERCISE_A = "22222222-2222-4222-8222-222222222221";
const EXERCISE_B = "22222222-2222-4222-8222-222222222222";
const SESSION_KEY = `gloss.practice-hints:${SESSION_ID}`;

type FakeStorage = PracticeHintStorage & { readonly values: Map<string, string> };

function createStorage(initial?: Record<string, string>): FakeStorage {
  const values = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

/** A fresh adapter over the same backing map models a page reload. */
function reopen(values: Map<string, string>): PracticeHintStorage {
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("practice hint cache", () => {
  it("round-trips revealed hint blocks across a simulated reload", () => {
    const session = createStorage();

    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "Notice the shape of the phrase." }, session);
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 2, text: "Consider the words around it." }, session);
    appendPracticeHint(SESSION_ID, EXERCISE_B, { level: 1, text: "Start with the first word." }, session);

    const afterReload = reopen(session.values);

    expect(readPracticeHints(SESSION_ID, EXERCISE_A, afterReload)).toEqual([
      { level: 1, text: "Notice the shape of the phrase." },
      { level: 2, text: "Consider the words around it." },
    ]);
    expect(readPracticeHints(SESSION_ID, EXERCISE_B, afterReload)).toEqual([
      { level: 1, text: "Start with the first word." },
    ]);
    expect(readPracticeHints(OTHER_SESSION_ID, EXERCISE_A, afterReload)).toEqual([]);
    expect(readPracticeHints(SESSION_ID, "unknown-exercise", afterReload)).toEqual([]);
  });

  it("rejects malformed and untrusted stored data", () => {
    const tooLong = "x".repeat(PRACTICE_HINT_TEXT_MAX_LENGTH + 1);
    const invalidPayloads = [
      "not json",
      "null",
      JSON.stringify({ version: 1, exercises: "nope" }),
      JSON.stringify({ version: 2, exercises: [] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: "nope" }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [null] }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [{ level: 0, text: "ok" }] }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [{ level: 4, text: "ok" }] }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [{ level: 1, text: "" }] }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [{ level: 1, text: "   " }] }] }),
      JSON.stringify({ version: 1, exercises: [{ exerciseId: EXERCISE_A, hints: [{ level: 1, text: tooLong }] }] }),
      JSON.stringify({
        version: 1,
        exercises: [{
          exerciseId: EXERCISE_A,
          hints: [{ level: 2, text: "second" }, { level: 1, text: "first" }],
        }],
      }),
      JSON.stringify({
        version: 1,
        exercises: [{
          exerciseId: EXERCISE_A,
          hints: [{ level: 1, text: "first" }, { level: 1, text: "again" }],
        }],
      }),
      JSON.stringify({
        version: 1,
        exercises: [{
          exerciseId: EXERCISE_A,
          hints: [1, 2, 3, 4].map((level) => ({ level, text: `hint ${level}` })),
        }],
      }),
    ];

    for (const payload of invalidPayloads) {
      const storage = createStorage({ [SESSION_KEY]: payload });
      expect(readPracticeHints(SESSION_ID, EXERCISE_A, storage), payload).toEqual([]);
    }

    const withExtras = createStorage({
      [SESSION_KEY]: JSON.stringify({
        version: 1,
        exercises: [{
          exerciseId: EXERCISE_A,
          hints: [{ level: 1, text: "Ok", answer: "secret", target: "secret" }],
        }],
      }),
    });
    expect(readPracticeHints(SESSION_ID, EXERCISE_A, withExtras)).toEqual([{ level: 1, text: "Ok" }]);
  });

  it("stores only level and text and recovers after malformed data", () => {
    const storage = createStorage({ [SESSION_KEY]: "{broken" });

    const stored = appendPracticeHint(
      SESSION_ID,
      EXERCISE_A,
      { level: 1, text: "  Keep the server wording.  ", answer: "not allowed", target: "not allowed" } as never,
      storage,
    );

    expect(stored).toEqual([{ level: 1, text: "  Keep the server wording.  " }]);
    expect(stored[0]).not.toHaveProperty("answer");
    expect(stored[0]).not.toHaveProperty("target");

    const persisted = JSON.parse(storage.values.get(SESSION_KEY) ?? "{}") as {
      exercises?: Array<{ hints?: Array<Record<string, unknown>> }>;
    };
    expect(persisted.exercises?.[0]?.hints).toEqual([{ level: 1, text: "  Keep the server wording.  " }]);
    expect(readPracticeHints(SESSION_ID, EXERCISE_A, reopen(storage.values))).toEqual(stored);
  });

  it("appends idempotently by level and keeps levels ascending", () => {
    const storage = createStorage();

    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 2, text: "second" }, storage);
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "first" }, storage);
    const afterDuplicate = appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 2, text: "changed" }, storage);

    expect(afterDuplicate).toEqual([
      { level: 1, text: "first" },
      { level: 2, text: "second" },
    ]);

    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 3, text: "third" }, storage);
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 3, text: "third again" }, storage);

    expect(readPracticeHints(SESSION_ID, EXERCISE_A, storage)).toEqual([
      { level: 1, text: "first" },
      { level: 2, text: "second" },
      { level: 3, text: "third" },
    ]);
  });

  it("returns existing hints unchanged when the candidate is invalid", () => {
    const storage = createStorage();
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "first" }, storage);

    const invalid: PracticeHintEntry[][] = [
      appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 4, text: "fourth" }, storage),
      appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "" }, storage),
      appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "x".repeat(PRACTICE_HINT_TEXT_MAX_LENGTH + 1) }, storage),
    ];

    for (const entries of invalid) expect(entries).toEqual([{ level: 1, text: "first" }]);
  });

  it("clears one exercise or every exercise for a session", () => {
    const storage = createStorage();
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "a1" }, storage);
    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 2, text: "a2" }, storage);
    appendPracticeHint(SESSION_ID, EXERCISE_B, { level: 1, text: "b1" }, storage);
    appendPracticeHint(OTHER_SESSION_ID, EXERCISE_A, { level: 1, text: "other" }, storage);

    clearPracticeExerciseHints(SESSION_ID, EXERCISE_A, storage);

    expect(readPracticeHints(SESSION_ID, EXERCISE_A, storage)).toEqual([]);
    expect(readPracticeHints(SESSION_ID, EXERCISE_B, storage)).toEqual([{ level: 1, text: "b1" }]);
    expect(readPracticeHints(OTHER_SESSION_ID, EXERCISE_A, storage)).toEqual([{ level: 1, text: "other" }]);

    clearPracticeSessionHints(SESSION_ID, storage);

    expect(readPracticeHints(SESSION_ID, EXERCISE_B, storage)).toEqual([]);
    expect(storage.values.has(SESSION_KEY)).toBe(false);
    expect(readPracticeHints(OTHER_SESSION_ID, EXERCISE_A, storage)).toEqual([{ level: 1, text: "other" }]);
  });

  it("treats throwing or unavailable storage as empty no-ops", () => {
    const throwing: PracticeHintStorage = {
      getItem: () => { throw new Error("storage disabled"); },
      setItem: () => { throw new Error("storage disabled"); },
      removeItem: () => { throw new Error("storage disabled"); },
    };

    expect(readPracticeHints(SESSION_ID, EXERCISE_A, throwing)).toEqual([]);
    expect(() => appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "hint" }, throwing)).not.toThrow();
    expect(() => clearPracticeExerciseHints(SESSION_ID, EXERCISE_A, throwing)).not.toThrow();
    expect(() => clearPracticeSessionHints(SESSION_ID, throwing)).not.toThrow();

    expect(readPracticeHints(SESSION_ID, EXERCISE_A, null)).toEqual([]);
    expect(appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "hint" }, null)).toEqual([]);

    vi.stubGlobal("sessionStorage", undefined);
    expect(readPracticeHints(SESSION_ID, EXERCISE_A)).toEqual([]);
    expect(appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "hint" })).toEqual([]);
    expect(() => clearPracticeSessionHints(SESSION_ID)).not.toThrow();
  });

  it("defaults to the sessionStorage global when available", () => {
    const storage = createStorage();
    vi.stubGlobal("sessionStorage", storage);

    appendPracticeHint(SESSION_ID, EXERCISE_A, { level: 1, text: "persisted" });

    expect(readPracticeHints(SESSION_ID, EXERCISE_A)).toEqual([{ level: 1, text: "persisted" }]);
  });
});
