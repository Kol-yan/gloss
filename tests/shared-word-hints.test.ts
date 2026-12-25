// Words to learn beside corrections and clearer sentences, how calm a whole
// letter stays, and when the badge turns. The extension and the Mac app share
// this core.
import { describe, expect, it } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import { BadgeWait, WAIT_SHOWS_AFTER_MS, WAIT_STAYS_MS } from "@/shared/suggestions/badge-wait";
import { buildCheckRows, MAX_HINTS_PER_SCREEN, mergeCheckSuggestions, SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { splitSentences } from "@/shared/writing/text";

let serial = 0;
function on(text: string, original: string, replacement: string, extra: Partial<Suggestion> = {}): Suggestion {
  const start = text.indexOf(original);
  if (start < 0) throw new Error(`not in the text: ${original}`);
  return {
    id: `s${++serial}`, source: "ai", category: "error", start, end: start + original.length, original, replacement,
    reason: "test", meaningChange: false, meaning: null, ...extra,
  };
}
const wordFor = (text: string, original: string, replacement: string, word: string, rank = 0) =>
  on(text, original, replacement, { origin: "learning", category: "expression", word: { text: word, rank } });
const wording = (text: string, original: string, replacement: string) => on(text, original, replacement, { category: "expression" });
const clearer = (text: string, original: string, replacement: string) => on(text, original, replacement, { category: "style" });
const texts = (list: Suggestion[]) => list.map((item) => item.replacement);
const loud = (list: Suggestion[]) => texts(list.filter((item) => !item.quiet));
const merge = (text: string, model: Suggestion[], gone: Suggestion[] = []) =>
  mergeCheckSuggestions(text, [], model, (item) => gone.some((other) => other.id === item.id));

describe("words to learn in a checked text", () => {
  const text = "We have to move the call to a later date. He is not willing to help. Please make the plan easier to understand.";
  const later = wordFor(text, "move the call to a later date", "postpone the call", "postpone", 2);
  const unwilling = wordFor(text, "not willing", "reluctant", "reluctant", 0);
  const clear = wordFor(text, "make the plan easier to understand", "clarify the plan", "clarify", 1);

  it("arrive with the answer of the check and get a row of their own", () => {
    const session = new SentenceCheckSession();
    session.complete(session.take(text)!, [later], "hash");
    const shown = merge(text, session.results(text).map((item) => item.suggestion));
    expect(shown).toMatchObject([{ origin: "learning", replacement: "postpone the call" }]);
    expect(buildCheckRows(text, shown)).toMatchObject([{ tab: "learning", group: false }]);
  });

  it("are at most two in a text, today's word first, and the next one follows a dismissal", () => {
    expect(texts(merge(text, [later, unwilling, clear]))).toEqual(["reluctant", "clarify the plan"]);
    expect(texts(merge(text, [later, unwilling, clear], [unwilling]))).toEqual(["postpone the call", "clarify the plan"]);
  });

  it("are one per sentence, and each word shows once", () => {
    const twice = "Move the call to later. Move the lunch to later.";
    const a = wordFor(twice, "Move the call to later", "Postpone the call", "postpone");
    const b = wordFor(twice, "Move the lunch to later", "Postpone the lunch", "postpone");
    expect(texts(merge(twice, [b, a]))).toEqual(["Postpone the call"]);
    expect(texts(merge(twice, [a, wordFor(twice, "Move", "Shift", "shift", 1)]))).toEqual(["Postpone the call"]);
  });

  it("never hide a mistake and wait while one is in their words", () => {
    const wrong = text.replace("not willing", "not wiling");
    const fix = on(wrong, "wiling", "willing");
    const offer = wordFor(wrong, "not wiling", "reluctant", "reluctant");
    expect(texts(merge(wrong, [offer, fix]))).toEqual(["willing"]);
    expect(texts(mergeCheckSuggestions(wrong, [{ ...fix, source: "local" }], [offer]))).toEqual(["willing"]);
    expect(texts(merge(wrong, [offer, fix], [fix]))).toEqual(["reluctant"]);
  });
});

describe("a calm letter of eight sentences", () => {
  const lines = [
    "Thank you for the call yesterday.",
    "Due to the fact that the parts was late, we did not start.",
    "We have to move the installation to a later date.",
    "It is a big problem for the team and it is not willing to wait.",
    "I am of the opinion that the new plan is something that is good.",
    "The costs went up a lot in the last month.",
    "Can you make the next step easier to understand?",
    "I look forward to your answer.",
  ];
  const letter = lines.join(" ");
  const mistake = on(letter, "was late", "were late");
  const model = [
    mistake,
    clearer(letter, lines[1], "The parts were late, so we did not start."),
    wording(letter, "did not start", "held off"),
    wordFor(letter, "move the installation to a later date", "postpone the installation", "postpone"),
    wording(letter, "have to", "need to"),
    wording(letter, "big problem", "major obstacle"),
    wordFor(letter, "not willing", "reluctant", "reluctant", 1),
    clearer(letter, lines[4], "I think the new plan is good."),
    wording(letter, "went up a lot", "soared"),
    wordFor(letter, "make the next step easier to understand", "clarify the next step", "clarify", 2),
  ];
  const sentenceOf = (item: Suggestion) => splitSentences(letter).findIndex((s) => s.start <= item.start && item.end <= s.end);

  it("shows every mistake and three hints, one per sentence; the rest waits in the list", () => {
    const shown = merge(letter, model);
    expect(loud(shown)).toEqual(["were late", "postpone the installation", "reluctant", "I think the new plan is good."]);
    const hints = shown.filter((item) => item.category !== "error" && !item.quiet);
    expect(hints).toHaveLength(MAX_HINTS_PER_SCREEN);
    expect(new Set(hints.map(sentenceOf)).size).toBe(hints.length);
    expect(texts(shown.filter((item) => item.quiet))).toEqual(["held off", "need to", "major obstacle", "soared"]);
    expect(buildCheckRows(letter, shown)).toHaveLength(shown.length);
  });

  it("puts the clearer sentence before a word in the same sentence", () => {
    const text = "It is a fact that he is not willing to help us.";
    const both = [wordFor(text, "not willing", "reluctant", "reluctant"), clearer(text, text, "He does not want to help us.")];
    expect(loud(merge(text, both))).toEqual(["He does not want to help us."]);
    expect(merge(text, both)).toHaveLength(2);
    expect(loud(merge(text, both, [both[1]]))).toEqual(["reluctant"]);
  });

  it("lets the next hint through when one is taken away", () => {
    const gone = model.filter((item) => ["reluctant", "postpone the installation"].includes(item.replacement));
    const next = loud(merge(letter, model, gone));
    expect(next).toHaveLength(4);
    expect(next).toContain("clarify the next step");
    // Marks from an earlier merge do not stick.
    const again = mergeCheckSuggestions(letter, [], merge(letter, model), (item) => gone.some((other) => other.id === item.id));
    expect(loud(again)).not.toContain("reluctant");
  });

  it("counts per screen, so the end of a long text has hints too", () => {
    const long = Array.from({ length: 30 }, (_, index) => `Line number ${index} is very good now.`).join(" ");
    const all = splitSentences(long).map((s) => ({ ...wording(long, "very good", "great"), start: s.start + s.text.indexOf("very good"), end: s.start + s.text.indexOf("very good") + 9 }));
    const at = merge(long, all).flatMap((item) => (item.quiet ? [] : [splitSentences(long).findIndex((s) => s.start <= item.start && item.end <= s.end)]));
    expect(at).toEqual([0, 1, 2, 12, 13, 14, 24, 25, 26]);
  });
});

describe("the turning badge", () => {
  function clock() {
    let now = 0;
    let jobs: { at: number; run: () => void }[] = [];
    const drawn: [number, boolean][] = [];
    const wait: BadgeWait = new BadgeWait({
      now: () => now,
      set: (run, ms) => { const job = { at: now + ms, run }; jobs.push(job); return job; },
      clear: (job) => { jobs = jobs.filter((item) => item !== job); },
    }, () => note());
    const note = () => { if ((drawn.at(-1)?.[1] ?? false) !== wait.spinning) drawn.push([now, wait.spinning]); };
    return {
      drawn, wait,
      set(waiting: boolean) { wait.update(waiting); note(); },
      go(ms: number) {
        const end = now + ms;
        for (;;) {
          const next = jobs.filter((job) => job.at <= end).sort((a, b) => a.at - b.at)[0];
          if (!next) break;
          jobs = jobs.filter((job) => job !== next);
          now = next.at;
          next.run();
        }
        now = end;
      },
    };
  }

  it("shows the first check at once and long enough to be seen", () => {
    const c = clock();
    c.set(true);
    c.go(40);
    c.set(false);
    c.go(5000);
    expect(c.drawn).toEqual([[0, true], [WAIT_STAYS_MS, false]]);
  });

  it("does not move while a person types, and turns when an answer takes longer", () => {
    const c = clock();
    c.set(true); c.go(700); c.set(false); c.go(1000);
    const before = c.drawn.length;
    for (let letter = 0; letter < 20; letter += 1) { c.set(true); c.go(60); c.set(false); c.go(90); }
    expect(c.drawn).toHaveLength(before);
    c.set(true);
    c.go(WAIT_SHOWS_AFTER_MS - 1);
    expect(c.wait.spinning).toBe(false);
    c.go(1);
    expect(c.wait.spinning).toBe(true);
    c.go(2000); c.set(false);
    expect(c.wait.spinning).toBe(false);
    expect(c.drawn).toHaveLength(before + 2);
  });

  it("starts over for another field", () => {
    const c = clock();
    c.set(true); c.set(false);
    c.wait.reset();
    expect(c.wait.spinning).toBe(false);
    c.set(true);
    expect(c.wait.spinning).toBe(true);
  });
});
