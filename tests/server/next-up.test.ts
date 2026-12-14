import { describe, expect, it } from "vitest";
import {
  contentWords,
  leadingSignal,
  nextUpScore,
  nextUpSignals,
  rankNextUp,
  stem,
  stemSet,
  type NextUpCandidate,
} from "@/server/learning/priority/next-up";
import { NEXT_UP_SIZE, NEXT_UP_WEIGHTS } from "@/server/learning/priority/settings";
import type { StoredWord } from "@/server/learning/priority/types";

function word(id: string, over: Partial<StoredWord> = {}): StoredWord {
  return {
    expressionId: id,
    learnerId: "learner",
    text: id,
    normalized: id.toLowerCase(),
    source: "starter",
    status: "learning",
    band: "common",
    rung: 1,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: null,
    consecutiveErrors: 0,
    answers: 0,
    correctAnswers: 0,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function candidate(
  id: string,
  over: Partial<StoredWord> = {},
  facts: Partial<NextUpCandidate["facts"]> = {},
): NextUpCandidate {
  return { word: word(id, over), facts: { profileWords: [], acceptedUses: 0, due: true, ...facts } };
}

const NO_TEXT: ReadonlySet<string> = new Set();

function ranked(candidates: NextUpCandidate[], own: ReadonlySet<string> = NO_TEXT, size = NEXT_UP_SIZE) {
  return rankNextUp(candidates, own, size);
}

describe("next up: four signals", () => {
  it("weights add up to one", () => {
    const total = Object.values(NEXT_UP_WEIGHTS).reduce((sum, value) => sum + value, 0);
    expect(total).toBeCloseTo(1, 10);
  });

  it("puts a word the person understands but does not use before a merely common new word", () => {
    const picks = ranked([
      candidate("alpha", { band: "core" }),
      candidate("bravo", { status: "ready", band: "uncommon", answers: 1, correctAnswers: 1 }),
    ]);
    expect(picks.map((pick) => pick.word.expressionId)).toEqual(["bravo", "alpha"]);
  });

  it("moves a word up when it fits the person's own texts", () => {
    const own = stemSet(contentWords("The deadline slipped because of a bottleneck in testing."));
    const plain = candidate("delta", { band: "common" }, { profileWords: contentWords("A small sweet fruit.") });
    const fits = candidate("echo", { band: "common" }, { profileWords: contentWords("A slow testing stage.") });
    expect(ranked([plain, fits], own).map((pick) => pick.word.expressionId)).toEqual(["echo", "delta"]);
    expect(ranked([plain, fits], NO_TEXT).map((pick) => pick.word.expressionId)).toEqual(["delta", "echo"]);
  });

  it("gives the full fit signal to a word the person already reached for in their own text", () => {
    const own = stemSet(contentWords("I was reluctant to join the call."));
    const signals = nextUpSignals(candidate("reluctant"), own);
    expect(signals.reachedFor).toBe(true);
    expect(signals.fit).toBe(1);
  });

  it("counts progress: a word with correct answers and one own use comes before an untouched one of the same frequency", () => {
    const started = candidate("golf", { answers: 3, correctAnswers: 3 }, { acceptedUses: 1 });
    const untouched = candidate("hotel", {});
    expect(ranked([untouched, started]).map((pick) => pick.word.expressionId)).toEqual(["golf", "hotel"]);
  });

  it("orders brand-new words by how common they are", () => {
    const picks = ranked([
      candidate("rare-one", { band: "rare" }),
      candidate("core-one", { band: "core" }),
      candidate("uncommon-one", { band: "uncommon" }),
    ]);
    expect(picks.map((pick) => pick.word.expressionId)).toEqual(["core-one", "uncommon-one", "rare-one"]);
  });

  it("breaks ties by frequency, then by the older word, then by id, so the order never flickers", () => {
    const a = candidate("same-b", { createdAt: "2026-12-02T00:00:00.000Z" });
    const b = candidate("same-a", { createdAt: "2026-12-02T00:00:00.000Z" });
    const c = candidate("same-c", { createdAt: "2026-11-30T00:00:00.000Z" });
    expect(ranked([a, b, c]).map((pick) => pick.word.expressionId)).toEqual(["same-c", "same-a", "same-b"]);
  });

  it("leaves out active, hidden, finished, not-due and duplicate words and stops at the list size", () => {
    const picks = ranked([
      candidate("one", { status: "active" }),
      candidate("two", { status: "hidden" }),
      candidate("three", {}, { acceptedUses: 2 }),
      candidate("four", {}, { due: false }),
      candidate("five", { normalized: "dup" }),
      candidate("six", { normalized: "dup" }),
      candidate("seven"),
      candidate("eight"),
      candidate("nine"),
    ]);
    expect(picks).toHaveLength(NEXT_UP_SIZE);
    expect(picks.map((pick) => pick.word.normalized)).not.toContain("one");
    expect(new Set(picks.map((pick) => pick.word.normalized)).size).toBe(picks.length);
    expect(picks.every((pick) => ["five", "seven", "eight", "nine", "six"].includes(pick.word.expressionId))).toBe(true);
  });
});

describe("next up: reason labels", () => {
  it("labels an understood-but-unused word 'not_used_yet'", () => {
    const [pick] = ranked([candidate("kilo", { status: "ready", band: "uncommon" })]);
    expect(pick).toMatchObject({ label: "not_used_yet", signal: "edge", reason: "You understand it. Time to use it." });
  });

  it("labels a word that fits the person's texts 'your_writing'", () => {
    const own = stemSet(contentWords("We reviewed the quarterly budget forecast together."));
    const [pick] = ranked([candidate("lima", { band: "uncommon" }, { profileWords: contentWords("A forecast of money.") })], own);
    expect(pick).toMatchObject({ label: "your_writing", reason: "Close to what you wrote this week." });
  });

  it("says so when the person already wrote the word itself", () => {
    const own = stemSet(contentWords("It was a meticulous plan."));
    const [pick] = ranked([candidate("meticulous", { band: "uncommon" })], own);
    expect(pick).toMatchObject({ label: "your_writing", reason: "You reached for it in your own writing." });
  });

  it("labels a word the person has used on their own once 'in_progress'", () => {
    const [pick] = ranked([candidate("mike", { band: "rare", answers: 3, correctAnswers: 3 }, { acceptedUses: 1 })]);
    expect(pick).toMatchObject({
      label: "in_progress",
      signal: "progress",
      reason: "You used it on your own once. One more time makes it active.",
    });
  });

  it("calls a word with correct answers but no own use 'not_used_yet'", () => {
    const [pick] = ranked([candidate("nova", { band: "rare", answers: 3, correctAnswers: 3 })]);
    expect(pick).toMatchObject({ label: "not_used_yet" });
  });

  it("labels a very common new word 'common', and a less common one 'useful'", () => {
    const [common] = ranked([candidate("oscar", { band: "core" })]);
    expect(common).toMatchObject({ label: "common", reason: "Very common, and new to you.", brandNew: true });
    const [useful] = ranked([candidate("papa", { band: "uncommon" })]);
    expect(useful).toMatchObject({ label: "useful", reason: "Worth knowing, and new to you." });
  });

  it("never shows a number or a signal name in a reason", () => {
    const picks = ranked([
      candidate("a1", { status: "ready" }),
      candidate("a2", { band: "core" }),
      candidate("a3", { answers: 2, correctAnswers: 2 }),
    ]);
    for (const pick of picks) {
      expect(pick.reason).not.toMatch(/\d|score|signal|weight/i);
      expect(pick.reason.endsWith(".")).toBe(true);
    }
  });

  it("names the strongest signal and keeps the score between zero and one", () => {
    const signals = nextUpSignals(candidate("quebec", { status: "ready", band: "core", answers: 3, correctAnswers: 3 }), NO_TEXT);
    expect(leadingSignal(signals)).toBe("edge");
    const score = nextUpScore(signals);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeLessThanOrEqual(1);
  });
});

describe("next up: own text helpers", () => {
  it("keeps content words and drops short and function words", () => {
    expect(contentWords("The quick brown fox, with a very big hat!")).toEqual(["quick", "brown"]);
    expect(contentWords("")).toEqual([]);
  });

  it("matches simple endings", () => {
    expect(stem("meetings")).toBe(stem("meeting"));
    expect(stem("planned")).toBe("plann");
    expect(stem("meetings")).toBe("meet");
    expect(stem("class")).toBe("class");
    expect(stem("plan")).toBe("plan");
  });
});

describe("next up: a realistic learner sees different true reasons", () => {
  const own = stemSet(
    [
      "The deadline slipped because of a bottleneck in testing.",
      "I wrote a meticulous plan for the launch.",
      "We reviewed the quarterly budget forecast together.",
    ].flatMap(contentWords),
  );
  const mixed = () => [
    candidate("meticulous", { status: "ready", band: "uncommon", correctAnswers: 1, answers: 1 }),
    candidate("forecast", { status: "ready", band: "common", correctAnswers: 1, answers: 1 }, { profileWords: contentWords("A budget estimate.") }),
    candidate("remain", { status: "ready", band: "core", correctAnswers: 1, answers: 1 }),
    candidate("steady", { status: "ready", band: "uncommon", correctAnswers: 1, answers: 1 }),
  ];

  it("never shows the same label on every row when the facts differ", () => {
    const picks = ranked(mixed(), own);
    expect(picks).toHaveLength(3);
    expect(new Set(picks.map((pick) => pick.label)).size).toBeGreaterThan(1);
    expect(picks.map((pick) => pick.label)).toContain("your_writing");
    expect(picks.map((pick) => pick.label)).toContain("common");
  });

  it("shows 'your_writing' on the word the person reached for, even when it ranks first", () => {
    const picks = ranked(mixed(), own);
    const meticulous = picks.find((pick) => pick.word.expressionId === "meticulous");
    expect(meticulous?.label).toBe("your_writing");
    if (picks[0]?.word.expressionId === "meticulous") expect(picks[0].label).toBe("your_writing");
    expect(new Set(picks.map((pick) => pick.label)).size).toBeGreaterThan(1);
  });

  it("only claims a label whose own fact holds", () => {
    for (const pick of ranked(mixed(), own)) {
      if (pick.label === "your_writing") expect(["meticulous", "forecast"]).toContain(pick.word.expressionId);
      if (pick.label === "common") expect(["core", "common"]).toContain(pick.word.band);
      if (pick.label === "in_progress") expect(pick.word.expressionId).not.toBe("steady");
    }
  });
});
