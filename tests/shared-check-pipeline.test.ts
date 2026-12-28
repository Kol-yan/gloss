import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import {
  buildCheckRows,
  CHECK_BATCH_MAX_SENTENCES,
  CHECK_BATCH_MAX_TEXT_LENGTH,
  CHECK_MEMORY_MAX_SENTENCES,
  CHECK_PAUSE_MS,
  fixAllCandidates,
  mergeCheckSuggestions,
  MIN_MODEL_WORDS,
  SentenceCheckSession,
  firstPause,
  mayLeaveNow,
  nextPause,
  sentenceLeft,
  sentenceReady,
  UNFINISHED_PAUSE_MS,
  type CheckBatch,
} from "@/shared/writing/check-pipeline";
import { createDoc, editorReducer } from "@/shared/writing/editor-reducer";
import { MAX_DETECT_SENTENCES, MAX_DETECT_TOTAL_TEXT_LENGTH, MAX_MEMORY_ONLY_SENTENCES } from "@/shared/contracts";
import { splitSentences } from "@/shared/writing/text";
import { whitespaceActionLabel } from "@/shared/suggestions/sentence-groups";
import fixture from "./fixtures/sentence-proofread-response.json";

type FixtureHunk = {
  original: string;
  replacement: string;
  start: number;
  end: number;
  reason: string;
  category: string;
  meaningChange: boolean;
};
type FixtureData = {
  text: string;
  sentences: { sentence: string; start: number; end: number; local: FixtureHunk[]; model: FixtureHunk[] }[];
};
const sample = fixture as FixtureData;

function fix(
  id: string,
  source: Suggestion["source"],
  start: number,
  original: string,
  replacement: string,
  extra: Partial<Suggestion> = {},
): Suggestion {
  return {
    id,
    source,
    category: "error",
    start,
    end: start + original.length,
    original,
    replacement,
    reason: "test",
    meaningChange: false,
    meaning: null,
    ...extra,
  };
}

function fromHunk(hunk: FixtureHunk, id: string, source: Suggestion["source"]): Suggestion {
  return {
    id,
    source,
    category: hunk.category as Suggestion["category"],
    start: hunk.start,
    end: hunk.end,
    original: hunk.original,
    replacement: hunk.replacement,
    reason: hunk.reason,
    meaningChange: hunk.meaningChange,
    meaning: null,
  };
}

function fixtureLocal(): Suggestion[] {
  return sample.sentences.flatMap((s, i) => s.local.map((hunk, k) => fromHunk(hunk, `local-${i}-${k}`, "local")));
}

function fixtureModel(): Suggestion[] {
  return sample.sentences.flatMap((s, i) => s.model.map((hunk, k) => fromHunk(hunk, `model-${i}-${k}`, "ai")));
}

function take(session: SentenceCheckSession, text: string): CheckBatch {
  const batch = session.take(text);
  if (!batch) throw new Error("expected a batch");
  return batch;
}

describe("sentence check session", () => {
  it("uses a short pause, a longer one for an unfinished sentence and the three-word model minimum", () => {
    expect(CHECK_PAUSE_MS).toBe(400);
    expect(UNFINISHED_PAUSE_MS).toBe(2000);
    expect(MIN_MODEL_WORDS).toBe(3);
    expect(CHECK_MEMORY_MAX_SENTENCES).toBe(MAX_MEMORY_ONLY_SENTENCES);
  });

  it("keeps its batch limits equal to the contract limits", () => {
    expect(CHECK_BATCH_MAX_SENTENCES).toBe(MAX_DETECT_SENTENCES);
    expect(CHECK_BATCH_MAX_TEXT_LENGTH).toBe(MAX_DETECT_TOTAL_TEXT_LENGTH);
  });

  it("checks and rebases the owner sample in a webview without Intl.Segmenter", () => {
    const olderIntl = Object.create(Intl);
    Object.defineProperty(olderIntl, "Segmenter", { value: undefined });
    vi.stubGlobal("Intl", olderIntl);
    try {
      const session = new SentenceCheckSession();
      const text = sample.text + "    ";
      const batch = take(session, text);
      expect(batch.sentences).toEqual(sample.sentences.map((sentence) => sentence.sentence));
      expect(session.complete(batch, fixtureModel())).toBe(true);
      expect(session.results(text).map(({ suggestion }) => suggestion.replacement)).toContain("went");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends each sentence once and never sends an unchanged sentence again", () => {
    const session = new SentenceCheckSession();
    const batch = take(session, sample.text);
    expect(batch.sentences).toEqual(sample.sentences.map((s) => s.sentence));
    expect(batch.text).toBe(sample.text);
    expect(session.complete(batch, fixtureModel(), "hash-1")).toBe(true);
    expect(session.take(sample.text)).toBeNull();

    const edited = sample.text.replace("yesterday", "today");
    const next = take(session, edited);
    expect(next.sentences).toEqual(["She go to work today and buyed a apple."]);
  });

  it("sends only authorized sentences at a positive epoch and hides the rest", () => {
    const session = new SentenceCheckSession();
    const text = "She go home. We was there.";
    expect(session.take(text, () => false)).toBeNull();
    expect(session.pending(text, () => false)).toEqual([]);
    const batch = session.take(text, (sentence) => sentence === "We was there.");
    expect(batch?.sentences).toEqual(["We was there."]);
    // The skipped sentence is neither picked nor marked: authorizing it later takes it.
    const next = session.take(text, () => true);
    expect(next?.sentences).toEqual(["She go home."]);
  });

  it("retries failed sentences without requesting a successful answer again", () => {
    const session = new SentenceCheckSession();
    const clean = "The first sentence is fine.";
    const text = `${clean} The second needs review.`;
    session.complete(take(session, clean), []);
    session.fail(take(session, text));
    expect(session.take(text)).toBeNull();
    session.retryFailed(text);
    expect(take(session, text).sentences).toEqual(["The second needs review."]);
  });

  it("keeps trailing spaces out of sentences, requests and pending ranges", () => {
    const text = "She go to work yesterday.   I want to explain you the situation.  ";
    const session = new SentenceCheckSession();
    const batch = take(session, text);
    expect(batch.sentences).toEqual(["She go to work yesterday.", "I want to explain you the situation."]);
    expect(batch.text).toBe("She go to work yesterday. I want to explain you the situation.");
    expect(session.pending(text).map((range) => text.slice(range.start, range.end))).toEqual(batch.sentences);
  });

  it("packs at most eight sentences and 6000 UTF-16 units into one request", () => {
    const many = Array.from({ length: 10 }, (_, i) => `Sentence ${i + 1} is here.`).join(" ");
    const session = new SentenceCheckSession();
    const first = take(session, many);
    expect(first.sentences).toHaveLength(8);
    expect(session.complete(first, [], "h")).toBe(true);
    expect(take(session, many).sentences).toEqual(["Sentence 9 is here.", "Sentence 10 is here."]);

    // Capital letters after each period: a lowercase start would join the three into one sentence.
    // Each sentence carries three words so the model minimum lets it through.
    const long = ["A", "B", "C"].map((letter) => `${letter.repeat(2494)} one two.`).join(" ");
    const longSession = new SentenceCheckSession();
    const longFirst = take(longSession, long);
    expect(longFirst.text.length).toBeLessThanOrEqual(6000);
    expect(longFirst.sentences).toHaveLength(2);
    expect(longSession.complete(longFirst, [], "h")).toBe(true);
    expect(take(longSession, long).sentences).toHaveLength(1);
  });

  it("releases a deferred batch, and settles a failed one until reset", () => {
    const session = new SentenceCheckSession();
    const deferred = take(session, sample.text);
    session.defer(deferred);
    expect(session.pending(sample.text)).toHaveLength(3);
    const again = take(session, sample.text);
    expect(again.sentences).toEqual(deferred.sentences);

    session.fail(again);
    expect(session.take(sample.text)).toBeNull();
    expect(session.pending(sample.text)).toHaveLength(0);

    session.reset();
    expect(take(session, sample.text).sentences).toHaveLength(3);
  });

  it("counts a pause only when the promised wait is over, and stops after three", () => {
    const session = new SentenceCheckSession();
    const text = "She go to school.";
    // Asked once a minute during a promise of ten minutes: none of it counts.
    for (let minute = 0; minute < 10; minute += 1) {
      const batch = take(session, text);
      expect(session.isLastAttempt(batch, minute * 60_000)).toBe(false);
      expect(session.deferForRetry(batch, 600_000, minute * 60_000)).toBe(true);
    }
    // The promise is over, and the provider asks to wait again, twice.
    expect(session.deferForRetry(take(session, text), 700_000, 600_000)).toBe(true);
    const last = take(session, text);
    expect(session.isLastAttempt(last, 700_000)).toBe(true);
    expect(session.deferForRetry(last, 800_000, 700_000)).toBe(false);
    expect(session.take(text)).toBeNull();
    // A deliberate retry starts over.
    session.retryFailed(text);
    expect(session.deferForRetry(take(session, text), 900_000, 800_000)).toBe(true);
  });

  it("ignores the answer of a batch that was reset or copied", () => {
    const session = new SentenceCheckSession();
    const batch = take(session, sample.text);
    session.reset();
    expect(session.complete(batch, fixtureModel(), "h")).toBe(false);
    expect(session.results(sample.text)).toEqual([]);

    const fresh = take(session, sample.text);
    expect(session.complete({ ...fresh }, [], "h")).toBe(false);
    expect(session.complete(fresh, [], "h")).toBe(true);
  });

  it("drops invalid, cross-sentence and no-op answers, and keeps words to learn", () => {
    const session = new SentenceCheckSession();
    const batch = take(session, sample.text);
    const valid = fixtureModel()[0];
    const answers = [
      fix("wrong-text", "ai", 4, "gone", "went"),
      fix("crosses", "ai", 40, sample.text.slice(40, 50), "changed"),
      fix("no-op", "ai", 0, "She", "She"),
      fix("learning", "ai", 4, "go", "went", { origin: "learning" }),
      valid,
    ];
    session.complete(batch, answers, "h");
    expect(session.results(sample.text).map((r) => r.remoteId)).toEqual(["learning", valid.id]);
  });

  it("marks sentences without fixes as checked", () => {
    const session = new SentenceCheckSession();
    session.complete(take(session, sample.text), [], "h");
    expect(session.take(sample.text)).toBeNull();
    expect(session.results(sample.text)).toEqual([]);
    expect(session.pending(sample.text)).toEqual([]);
  });

  it("answers duplicated sentences once, with a distinct id for each occurrence", () => {
    const text = "Their is here. Their is here.";
    const session = new SentenceCheckSession();
    const batch = take(session, text);
    expect(batch.sentences).toEqual(["Their is here."]);
    session.complete(batch, [fix("m", "ai", 0, "Their is", "There are")], "h");
    const results = session.results(text);
    expect(results.map((r) => [r.suggestion.start, r.suggestion.end, r.remoteId])).toEqual([
      [0, 8, "m"],
      [15, 23, "m"],
    ]);
    expect(results[0].suggestion.id).not.toBe(results[1].suggestion.id);
    expect(results.every((r) => r.textHash === "h")).toBe(true);
  });

  it("keeps the text hash of a batch with its results", () => {
    const session = new SentenceCheckSession();
    const batch = take(session, sample.text);
    session.complete(batch, fixtureModel(), "hash-42");
    expect(session.results(sample.text)).toHaveLength(5);
    expect(session.results(sample.text).every((r) => r.textHash === "hash-42")).toBe(true);
  });

  it("does not return results for a sentence whose text has changed", () => {
    const session = new SentenceCheckSession();
    session.complete(take(session, sample.text), fixtureModel(), "h");
    const edited = sample.text.replace("yesterday", "today");
    const kept = session.results(edited).map((r) => r.suggestion.original);
    expect(kept).not.toContain("go");
    expect(kept).toEqual(["you the situation", "Their is", "of"]);
  });

  it("runs the sample through take, complete and results with the fixture answers", () => {
    const session = new SentenceCheckSession();
    session.complete(take(session, sample.text), fixtureModel(), "h");
    const results = session.results(sample.text);
    expect(results).toHaveLength(5);
    for (const result of results) {
      expect(sample.text.slice(result.suggestion.start, result.suggestion.end)).toBe(result.suggestion.original);
    }
  });
});

describe("sentence readiness", () => {
  const positionOf = (text: string, index = 0) => splitSentences(text)[index];

  it("knows when the person already writes past a sentence", () => {
    const text = "She go home.  We was there";
    const [first, second] = splitSentences(text);
    expect(sentenceLeft(first!, text.length, text)).toBe(true);
    expect(sentenceLeft(first!, first!.end, text)).toBe(false);
    expect(sentenceLeft(first!, first!.end + 1, text)).toBe(false);
    expect(sentenceLeft(first!, null, text)).toBe(false);
    expect(sentenceLeft(second!, 0, text)).toBe(true);
  });

  it("lets finished sentences leave at once only while the next one is written", () => {
    const ready = (text: string, caret: number | null, idle: number) =>
      splitSentences(text).filter(mayLeaveNow(text, caret, idle)).map((sentence) => sentence.text);
    const next = "She go home. We was";
    expect(ready(next, next.length, 0)).toEqual(["She go home."]);
    expect(ready("She go home. ", 13, 0)).toEqual([]);
    expect(ready("She go home. ", 13, CHECK_PAUSE_MS)).toEqual(["She go home."]);
    // An unknown caret keeps the short pause.
    expect(ready(next, null, 0)).toEqual([]);
    // A finished sentence that is being changed waits for the pause.
    expect(ready("She go home. We was late.", 18, 0)).toEqual([]);
    expect(firstPause(next, next.length)).toBe(0);
    expect(firstPause(next, null)).toBe(CHECK_PAUSE_MS);
    const long = "She go home. We was there";
    const waiting = splitSentences(long);
    expect(nextPause(long, long.length, 0, waiting)).toBe(UNFINISHED_PAUSE_MS);
    expect(nextPause(long, long.length, UNFINISHED_PAUSE_MS, waiting)).toBeNull();
  });

  it("keeps a corrected sentence back while its original is read, and gives it that answer", () => {
    const session = new SentenceCheckSession();
    const before = "I has a cat. She go home.";
    const after = "I have a cat. She go home.";
    const edits = [{ start: 2, end: 5, replacement: "have" }];
    const batch = session.take(before)!;
    session.derive(before, after, edits);
    expect(session.take(after)).toBeNull();
    expect(session.pending(after)).toHaveLength(2);
    session.complete(batch, []);
    session.derive(before, after, edits);
    expect(session.pending(after)).toEqual([]);
  });

  it("lets a corrected sentence go when its original got no answer", () => {
    const session = new SentenceCheckSession();
    const batch = session.take("I has a cat.")!;
    session.derive("I has a cat.", "I have a cat.", [{ start: 2, end: 5, replacement: "have" }]);
    session.fail(batch);
    expect(session.take("I have a cat.")?.sentences).toEqual(["I have a cat."]);
  });

  it("releases a finished sentence at the caret and an unfinished one only after the longer pause", () => {
    const finished = positionOf("She go to school.");
    const unfinished = positionOf("She go to school");
    const middle = finished.start + 4;
    expect(sentenceReady(finished, middle, 0)).toBe(true);
    expect(sentenceReady(unfinished, unfinished.end, 0)).toBe(false);
    expect(sentenceReady(unfinished, unfinished.end, UNFINISHED_PAUSE_MS - 1)).toBe(false);
    expect(sentenceReady(unfinished, unfinished.end, UNFINISHED_PAUSE_MS)).toBe(true);
    expect(sentenceReady(unfinished, null, 0)).toBe(true);
    expect(sentenceReady(unfinished, unfinished.start - 1, 0)).toBe(true);
    expect(sentenceReady(unfinished, unfinished.end + 1, 0)).toBe(true);
  });

  it("does not take a space after an unfinished sentence for leaving it", () => {
    const text = "I has read \nthe plan";
    const [first] = splitSentences(text);
    expect(first.text).toBe("I has read");
    expect(sentenceReady(first, first.end + 1, 0, text)).toBe(false);
    expect(sentenceReady(first, first.end + 1, UNFINISHED_PAUSE_MS, text)).toBe(true);
    // The caret on the next line has left it.
    expect(sentenceReady(first, first.end + 2, 0, text)).toBe(true);
  });

  it("accepts terminal punctuation followed by quotes or brackets", () => {
    const quoted = positionOf('She said "we should leave now."');
    const bracketed = positionOf("He agreed (reluctantly.)");
    expect(quoted.text.endsWith('."')).toBe(true);
    expect(bracketed.text.endsWith(".)")).toBe(true);
    expect(sentenceReady(quoted, quoted.end, 0)).toBe(true);
    expect(sentenceReady(bracketed, bracketed.end, 0)).toBe(true);
  });

  it("never releases a sentence below the model minimum", () => {
    const short = positionOf("Thanks again.");
    const exact = positionOf("We was happy.");
    expect(sentenceReady(short, null, 10000)).toBe(false);
    expect(sentenceReady(exact, exact.end, 0)).toBe(true);
  });

  it("keeps short sentences out of take but lets local checks see them", () => {
    const session = new SentenceCheckSession();
    expect(session.take("Thanks again.")).toBeNull();
    expect(session.take("We was happy.")).not.toBeNull();
  });
});

describe("cache-only lookups", () => {
  it("takes short and unfinished sentences without the model minimum or pause", () => {
    const session = new SentenceCheckSession();
    const text = "Thanks again. We was happy. My brother have two";
    const batch = session.takeMemory(text);
    expect(batch?.sentences).toEqual(["Thanks again.", "We was happy.", "My brother have two"]);
    expect(batch?.text).toBe(text);
  });

  it("skips answered, failed and already in-flight sentences and stays within its limits", () => {
    const session = new SentenceCheckSession();
    session.complete(take(session, "We was happy."), [], "h");
    session.fail(take(session, "My brother have two"));
    const text = "Thanks again. We was happy. My brother have two";
    const first = session.takeMemory(text);
    expect(first?.sentences).toEqual(["Thanks again."]);
    expect(session.takeMemory(text)).toBeNull();
    session.complete(first!, [], "h");

    const many = Array.from({ length: 300 }, (_, i) => `S${i} is here.`).join(" ");
    const chunk = session.takeMemory(many);
    expect(chunk?.sentences).toHaveLength(CHECK_MEMORY_MAX_SENTENCES);
    expect(chunk!.text.length).toBeLessThanOrEqual(CHECK_BATCH_MAX_TEXT_LENGTH);
  });

  it("uses the same occurrence predicate as take", () => {
    const session = new SentenceCheckSession();
    const text = "Their is here. Their is here.";
    expect(session.takeMemory(text, (_sentence, occurrence) => occurrence === 1)?.sentences).toEqual(["Their is here."]);
  });

  it("keeps unknown sentences new and drops them from in-flight", () => {
    const session = new SentenceCheckSession();
    const text = "Alpha was late. Delta came later.";
    const batch = session.takeMemory(text);
    expect(batch?.sentences).toEqual(["Alpha was late.", "Delta came later."]);
    expect(session.complete(batch!, [], "h", [1])).toBe(true);
    expect(session.cacheSummary(text)).toEqual({ hits: 1, total: 2 });
    expect(take(session, text).sentences).toEqual(["Delta came later."]);
  });

  it("allows a model dispatch while a memory lookup is pending and preserves its newer answer", () => {
    const session = new SentenceCheckSession();
    const text = "Alpha was late.";
    const lookup = session.takeMemory(text)!;
    const model = take(session, text);
    session.complete(model, [fix("model", "ai", 0, "Alpha", "One")]);
    session.complete(lookup, [fix("memory", "ai", 0, "Alpha", "Two")]);
    expect(session.results(text).map(({ remoteId }) => remoteId)).toEqual(["model"]);
    expect(session.take(text)).toBeNull();
  });

  it("ignores suggestions and out-of-range unknown indices for a cache-only batch", () => {
    const session = new SentenceCheckSession();
    const text = "Alpha was late. Delta came later.";
    const batch = session.takeMemory(text)!;
    const answer = fix("ai-alpha", "ai", 0, "Alpha", "One");
    expect(session.complete(batch, [answer], "h", [1, 7, -1])).toBe(true);
    expect(session.results(text).map((r) => r.remoteId)).toEqual(["ai-alpha"]);
  });
});

describe("dispatch counts with fake timers", () => {
  const STANDARD = "I has a cat. She go to school. We was happy.";

  function typingHost(session: SentenceCheckSession) {
    const calls: CheckBatch[] = [];
    let text = "";
    let caret: number | null = null;
    let lastEdit = 0;
    let timers: ReturnType<typeof setTimeout>[] = [];
    const fire = () => {
      const idle = Date.now() - lastEdit;
      const ready = new Set(
        splitSentences(text).filter((position) => sentenceReady(position, caret, idle)).map((p) => p.start),
      );
      for (;;) {
        const batch = session.take(text, (_sentence, _occurrence, position) => ready.has(position.start));
        if (!batch) break;
        calls.push(batch);
        session.complete(batch, [], "h");
      }
    };
    const arm = () => {
      for (const timer of timers) clearTimeout(timer);
      timers = [CHECK_PAUSE_MS, UNFINISHED_PAUSE_MS].map((ms) => setTimeout(fire, ms));
    };
    return {
      calls,
      type(next: string, gapMs = 0) {
        if (gapMs > 0) vi.advanceTimersByTime(gapMs);
        text = next;
        caret = text.length;
        lastEdit = Date.now();
        arm();
      },
      advance(ms: number) {
        vi.advanceTimersByTime(ms);
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("T1: one call at the pause for the changed sentence the caret left", () => {
    const session = new SentenceCheckSession();
    session.complete(take(session, STANDARD), [], "h");
    const host = typingHost(session);
    host.type("I has a cat. She go to schools. We was happy.");
    host.advance(CHECK_PAUSE_MS - 1);
    expect(host.calls).toHaveLength(0);
    host.advance(1);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].sentences).toEqual(["She go to schools."]);
    host.advance(3500);
    expect(host.calls).toHaveLength(1);
  });

  it("T5: typing the three standard sentences sends one call with all three", () => {
    const session = new SentenceCheckSession();
    const host = typingHost(session);
    for (let i = 1; i <= STANDARD.length; i += 1) {
      host.type(STANDARD.slice(0, i), i === 1 ? 0 : 200);
    }
    host.advance(CHECK_PAUSE_MS);
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0].sentences).toEqual(["I has a cat.", "She go to school.", "We was happy."]);
  });

  it("T6: the finished sentence goes at the pause and the unfinished caret sentence after the longer one", () => {
    const session = new SentenceCheckSession();
    const host = typingHost(session);
    host.type("She go to school. My brother have two");
    host.advance(CHECK_PAUSE_MS);
    expect(host.calls.map((call) => call.sentences)).toEqual([["She go to school."]]);
    host.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS);
    expect(host.calls.map((call) => call.sentences)).toEqual([
      ["She go to school."],
      ["My brother have two"],
    ]);
  });

  it("T6b: typing on cancels the longer pause and sends the completed sentence after the new pause", () => {
    const session = new SentenceCheckSession();
    const host = typingHost(session);
    host.type("She go to school. My brother have two");
    host.advance(CHECK_PAUSE_MS);
    expect(host.calls).toHaveLength(1);
    host.advance(UNFINISHED_PAUSE_MS - CHECK_PAUSE_MS - 1);
    host.type("She go to school. My brother have two cats.");
    host.advance(CHECK_PAUSE_MS - 1);
    expect(host.calls).toHaveLength(1);
    host.advance(1);
    expect(host.calls.map((call) => call.sentences)).toEqual([
      ["She go to school."],
      ["My brother have two cats."],
    ]);
  });

  it("T7: a two-word sentence sends nothing however long the pause", () => {
    const session = new SentenceCheckSession();
    const host = typingHost(session);
    host.type("Thanks again.");
    host.advance(5000);
    expect(host.calls).toHaveLength(0);
  });

  it("T8: a paste of 41 sentences goes out in six batches of eight", () => {
    const session = new SentenceCheckSession();
    const host = typingHost(session);
    const pasted = Array.from({ length: 41 }, (_, i) => `Sentence number ${i + 1} has four words.`).join(" ");
    host.type(pasted);
    host.advance(CHECK_PAUSE_MS);
    expect(host.calls).toHaveLength(6);
    expect(host.calls.map((call) => call.sentences.length)).toEqual([8, 8, 8, 8, 8, 1]);
    expect(host.calls.flatMap((call) => call.sentences)).toHaveLength(41);
    host.advance(UNFINISHED_PAUSE_MS);
    expect(host.calls).toHaveLength(6);
  });
});

describe("check memory: dismissals and derive (T13-T16)", () => {
  const STANDARD = "I has a cat. She go to school. We was happy.";
  const key = (n: number) => n.toString(16).padStart(64, "0");
  const at = (text: string, word: string) => text.indexOf(word);

  function completeStandard(session: SentenceCheckSession): void {
    const batch = take(session, STANDARD);
    expect(batch.sentences).toEqual(["I has a cat.", "She go to school.", "We was happy."]);
    const fixes = [
      fix("m-has", "ai", at(STANDARD, "has"), "has", "have", { decisionKey: key(1) }),
      fix("m-go", "ai", at(STANDARD, "go"), "go", "goes", { decisionKey: key(2) }),
      fix("m-school", "ai", at(STANDARD, "school"), "school", "schools", { decisionKey: key(3) }),
      fix("m-was", "ai", at(STANDARD, "was"), "was", "were", { decisionKey: key(4) }),
    ];
    expect(session.complete(batch, fixes, "hash-std")).toBe(true);
  }

  function dispatches(session: SentenceCheckSession, text: string): string[][] {
    const sent: string[][] = [];
    for (let batch = session.take(text); batch; batch = session.take(text)) {
      sent.push(batch.sentences);
      session.complete(batch, [], "h");
    }
    return sent;
  }

  it("T13 precise: one dispatch with only sentence 2, sentence 1 fix hidden, late answers filtered", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    session.dismiss(key(1));
    const edited = STANDARD.replace("school.", "schools.");
    const sent = dispatches(session, edited);
    expect(sent).toEqual([["She go to schools."]]);
    const results = session.results(edited).map(({ suggestion }) => suggestion.replacement);
    expect(results).not.toContain("have");
    expect(results).toContain("were");

    // A late answer carrying a dismissed key never surfaces.
    const session2 = new SentenceCheckSession();
    const batch = take(session2, edited);
    session2.dismiss(key(2));
    expect(session2.complete(batch, [
      fix("late-go", "ai", at(edited, "go"), "go", "goes", { decisionKey: key(2) }),
    ], "h")).toBe(true);
    expect(session2.results(edited)).toEqual([]);
    session2.applyDismissed([key(4)]);
    expect(session2.results(edited)).toEqual([]);
  });

  it("T14: applying a model fix derives with zero dispatches and the other fixes shifted", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    const after = STANDARD.replace("She go ", "She goes ");
    const edit = { start: at(STANDARD, "go"), end: at(STANDARD, "go") + 2, replacement: "goes" };
    expect(session.derive(STANDARD, after, [edit])).toBe(true);
    expect(session.take(after)).toBeNull();
    const results = session.results(after);
    const replacements = results.map(({ suggestion }) => suggestion.replacement);
    expect(replacements).not.toContain("goes"); // the applied fix is consumed in sentence 2
    expect(replacements).toEqual(expect.arrayContaining(["have", "schools", "were"]));
    const school = results.find(({ suggestion }) => suggestion.replacement === "schools")!;
    expect(school.suggestion.start).toBe(at(after, "school"));
    expect(school.remoteId).toBe("m-school");
    expect(school.textHash).toBe("hash-std");
    const was = results.find(({ suggestion }) => suggestion.replacement === "were")!;
    expect(was.suggestion.start).toBe(at(after, "was"));
  });

  it("T15: applying a local fix in a model-checked sentence derives with zero dispatches", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    const after = STANDARD.replace("We was ", "We were ");
    const edit = { start: at(STANDARD, "was"), end: at(STANDARD, "was") + 3, replacement: "were" };
    expect(session.derive(STANDARD, after, [edit])).toBe(true);
    expect(session.take(after)).toBeNull();
    const replacements = session.results(after).map(({ suggestion }) => suggestion.replacement);
    expect(replacements).toEqual(expect.arrayContaining(["have", "goes", "schools"]));
    expect(replacements.filter((r) => r === "were")).toHaveLength(0); // the model was->were fix was consumed by the local apply
  });

  it("T16: undoing an applied fix derives back with zero dispatches and the fix shows again", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    const after = STANDARD.replace("She go ", "She goes ");
    expect(session.derive(STANDARD, after, [
      { start: at(STANDARD, "go"), end: at(STANDARD, "go") + 2, replacement: "goes" },
    ])).toBe(true);
    expect(session.take(after)).toBeNull();
    expect(session.results(after).some(({ suggestion }) => suggestion.replacement === "goes" && suggestion.original === "go")).toBe(false);

    const undo = [{ start: at(after, "goes"), end: at(after, "goes") + 4, replacement: "go" }];
    expect(session.derive(after, STANDARD, undo)).toBe(true);
    expect(session.take(STANDARD)).toBeNull();
    const go = session.results(STANDARD).find(({ suggestion }) => suggestion.original === "go")!;
    expect(go.suggestion.replacement).toBe("goes");
    expect(go.suggestion.start).toBe(at(STANDARD, "go"));
    expect(go.suggestion.decisionKey).toBe(key(2));
  });

  it("derive rejects edits that do not produce the after text and stores nothing", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    const after = STANDARD.replace("She go ", "She goes ");
    expect(session.derive(STANDARD, after, [
      { start: at(STANDARD, "go"), end: at(STANDARD, "go") + 2, replacement: "went" },
    ])).toBe(false);
    expect(session.derive(STANDARD, after, [
      { start: at(STANDARD, "was"), end: at(STANDARD, "was") + 3, replacement: "were" },
      { start: at(STANDARD, "go"), end: at(STANDARD, "go") + 2, replacement: "goes" },
    ])).toBe(false);
    expect(session.take(after)?.sentences).toEqual(["She goes to school."]);
  });

  it("derive handles several applied edits across sentences in one call", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    const after = STANDARD.replace("I has ", "I have ").replace("We was ", "We were ");
    const first = at(STANDARD, "has");
    const second = at(STANDARD, "was");
    expect(session.derive(STANDARD, after, [
      { start: first, end: first + 3, replacement: "have" },
      { start: second, end: second + 3, replacement: "were" },
    ])).toBe(true);
    expect(session.take(after)).toBeNull();
    const replacements = session.results(after).map(({ suggestion }) => suggestion.replacement);
    expect(replacements).toEqual(expect.arrayContaining(["goes", "schools"]));
    expect(replacements).not.toContain("have");
  });

  it("reset clears dismissals by default and keeps them with keepDismissals", () => {
    const session = new SentenceCheckSession();
    completeStandard(session);
    session.applyDismissed([key(1), key(4)]);
    expect(session.results(STANDARD).map(({ suggestion }) => suggestion.replacement)).not.toContain("have");
    session.reset({ keepDismissals: true });
    completeStandard(session);
    const kept = session.results(STANDARD).map(({ suggestion }) => suggestion.replacement);
    expect(kept).not.toContain("have");
    expect(kept).not.toContain("were");
    expect(kept).toContain("goes");
    session.reset();
    completeStandard(session);
    expect(session.results(STANDARD).map(({ suggestion }) => suggestion.replacement)).toContain("have");
  });
});

describe("merge of local and model fixes", () => {
  it("keeps a local fix that is the same edit as a model fix and drops the model copy", () => {
    const text = "She go to work.";
    const local = fix("local-go", "local", 4, "go", "goes");
    const model = fix("ai-go", "ai", 4, "go", "goes");
    const merged = mergeCheckSuggestions(text, [local], [model]);
    expect(merged.map((s) => s.id)).toEqual(["local-go"]);
    expect(merged[0].source).toBe("local");
  });

  it("drops a local fix that disagrees with a model fix on the same words", () => {
    const text = "She go to work yesterday.";
    const merged = mergeCheckSuggestions(
      text,
      [fix("local-go", "local", 4, "go", "goes")],
      [fix("ai-went", "ai", 4, "go", "went")],
    );
    expect(merged.map((s) => s.replacement)).toEqual(["went"]);
  });

  it("drops a local insertion inside a model replacement and keeps one outside it", () => {
    const text = "She buyed a apple.";
    const model = fix("ai-buy", "ai", 4, "buyed a", "bought an");
    const insideLocal = fix("local-comma-inside", "local", 8, "", ",");
    const outsideLocal = fix("local-comma-end", "local", text.length, "", "!");
    const merged = mergeCheckSuggestions(text, [insideLocal, outsideLocal], [model]);
    expect(merged.map((s) => s.id).sort()).toEqual(["ai-buy", "local-comma-end"]);
  });

  it("keeps unrelated local fixes and spacing when a model fix sits elsewhere", () => {
    const text = "She  go to work. I want to explain you the situation.";
    const spacing = fix("local-space", "local", 3, "  ", " ");
    const model = fix("ai-explain", "ai", text.indexOf("you the situation"), "you the situation", "the situation to you");
    const merged = mergeCheckSuggestions(text, [spacing], [model]);
    expect(merged.map((s) => s.id)).toEqual(["local-space", "ai-explain"]);
  });

  it("leaves the comma of a short remark alone, and still stops one between two clauses", () => {
    const stop = (text: string, original: string, replacement: string): string[] => {
      const start = text.indexOf(original);
      const model: Suggestion = { id: "stop", source: "ai", category: "error", start, end: start + original.length, original, replacement, reason: "Comma splice.", meaning: null, meaningChange: false };
      return mergeCheckSuggestions(text, [], [model]).map((shown) => shown.id);
    };
    expect(stop("Sounds good, see you at 6.", ", see", ". See")).toEqual([]);
    expect(stop("The food was fine, nothing special.", ",", ";")).toEqual([]);
    expect(stop("Order a cake for Marta, she is turning 40.", ",", ";")).toEqual(["stop"]);
    expect(stop("Ring the plumber, the water is leaking.", ", the", ". The")).toEqual(["stop"]);
    expect(stop("Sounds good, sea you at 6.", ", sea", ", see")).toEqual(["stop"]);
  });

  it("keeps a word to learn back while a mistake is in its words", () => {
    const text = "She go to work.";
    const learning = fix("learn-go", "ai", 4, "go", "go", { origin: "learning", category: "expression", meaning: "to move" });
    const model = fix("ai-went", "ai", 4, "go", "went");
    const merged = mergeCheckSuggestions(text, [learning], [model]);
    expect(merged.map((s) => s.id)).toEqual(["ai-went"]);
  });

  it("matches the editor's duplicate rule: the local copy wins an identical edit", () => {
    const text = "She go to work.";
    const local = fix("local-go", "local", 4, "go", "goes");
    const ai = fix("ai-goes", "ai", 4, "go", "goes");
    let doc = createDoc(text);
    doc = editorReducer(doc, { type: "receive", source: "local", forText: text, suggestions: [local] });
    doc = editorReducer(doc, { type: "receive", source: "ai", forText: text, suggestions: [ai] });
    expect(doc.suggestions.map((s) => s.id)).toEqual(mergeCheckSuggestions(text, [local], [ai]).map((s) => s.id));
  });

  it("keeps local copies of model fixes with the same edit, and drops the rest that disagree", () => {
    const merged = mergeCheckSuggestions(sample.text, fixtureLocal(), fixtureModel());
    // "should of" -> "should have" and the model's "of" -> "have" are one edit (the same effective
    // change at the same place), so the local copy is kept, as the editor's duplicate rule does.
    expect(merged.map((s) => `${s.source}:${s.original}->${s.replacement}`)).toEqual([
      "ai:go->went",
      "local:buyed a->bought an",
      "ai:you the situation->the situation to you",
      "ai:Their is->There are",
      "local:should of->should have",
    ]);
  });

  it("drops an answer whose surrogate pair is split", () => {
    const text = "😀 go";
    const split = fix("split", "local", 1, "\uDE00", "x");
    expect(mergeCheckSuggestions(text, [split], [])).toEqual([]);
  });
});

describe("check rows", () => {
  it("keeps word corrections as word rows even when several sit in one sentence", () => {
    const text = "Their is many reasons why we should of left earlier.";
    const rows = buildCheckRows(text, [
      fix("ai-their", "ai", 0, "Their is", "There are"),
      fix("ai-of", "ai", text.indexOf("of left"), "of", "have"),
    ]);
    expect(rows.map((r) => [r.group, r.memberIds])).toEqual([
      [false, ["ai-their"]],
      [false, ["ai-of"]],
    ]);
    expect(rows[0].sentenceCorrected).toBe("There are many reasons why we should of left earlier.");
  });

  it("bundles a model rewrite into one sentence row that carries its bundle fields", () => {
    const merged = mergeCheckSuggestions(sample.text, fixtureLocal(), fixtureModel());
    const rows = buildCheckRows(sample.text, merged);
    const groups = rows.filter((r) => r.group);
    expect(groups).toHaveLength(1);
    const [group] = groups;
    const sentence = "I want to explain you the situation.";
    expect(group.suggestion.sentenceGroup).toBe(true);
    expect(group.suggestion.start).toBe(44);
    expect(group.suggestion.end).toBe(80);
    expect(group.suggestion.original).toBe(sentence);
    expect(group.suggestion.replacement).toBe("I want to explain the situation to you.");
    expect(group.sentenceCorrected).toBe(group.suggestion.replacement);
    expect(group.memberIds).toHaveLength(1);
    expect(group.suggestion.memberIds).toEqual(group.memberIds);
    expect(group.sentenceParts.filter((p) => p.kind !== "inserted").map((p) => p.text).join("")).toBe(sentence);
    expect(group.sentenceParts.filter((p) => p.kind !== "removed").map((p) => p.text).join("")).toBe(group.sentenceCorrected);
    expect(rows.filter((r) => !r.group)).toHaveLength(4);
  });

  it("keeps a single added word, an added punctuation mark and a short word swap as word rows", () => {
    const text = "We went store today. I explain you it. Thanks";
    const rows = buildCheckRows(text, [
      fix("ai-the", "ai", text.indexOf("store"), "store", "the store"),
      fix("ai-to", "ai", text.indexOf("explain you"), "explain you", "explain to you"),
      fix("ai-dot", "ai", text.length, "", "."),
    ]);
    expect(rows.map((r) => r.group)).toEqual([false, false, false]);
  });

  it("bundles two added words and a reordering into sentence rows", () => {
    const text = "I go store today.";
    const expansion = buildCheckRows(text, [fix("ai-phrase", "ai", 2, "go store", "go to the store")]);
    expect(expansion).toHaveLength(1);
    expect(expansion[0].group).toBe(true);
    expect(expansion[0].suggestion.replacement).toBe("I go to the store today.");
  });

  it("keeps a word row beside the sentence row of a rewrite in the same sentence", () => {
    const text = "She go to work yesterday.";
    const word = fix("ai-goes", "ai", 4, "go", "goes");
    const rewrite = fix("ai-office", "ai", text.indexOf("to work yesterday"), "to work yesterday", "to the office today");
    const rows = buildCheckRows(text, [word, rewrite]);
    expect(rows.map((r) => [r.id, r.group, r.memberIds])).toEqual([
      ["sentence-0-25", true, ["ai-office"]],
      ["ai-goes", false, ["ai-goes"]],
    ]);
    expect(rows[0].sentenceCorrected).toBe("She go to the office today.");
  });

  it("keeps AI wording in a row of its own on the AI tab, never as a corrected sentence", () => {
    const text = "I want to explain you the situation.";
    const rows = buildCheckRows(text, [
      fix("ai-style", "ai", text.indexOf("you the situation"), "you the situation", "the situation to you", { category: "style" }),
    ]);
    expect(rows[0].group).toBe(false);
    expect(rows[0].tab).toBe("ai");
  });

  it("keeps spacing as its own row, even inside a sentence with a model rewrite", () => {
    const text = "She  go to work yesterday.";
    const spacing = fix("local-space", "local", 3, "  ", " ", { category: "style" });
    const rewrite = fix("ai-office", "ai", text.indexOf("to work yesterday"), "to work yesterday", "to the office today");
    const rows = buildCheckRows(text, [spacing, rewrite]);
    expect(rows.map((r) => [r.id, r.group])).toEqual([
      ["sentence-0-26", true],
      ["local-space", false],
    ]);
    expect(whitespaceActionLabel(spacing.original, spacing.replacement)).toBe("Remove the extra space");
  });

  it("gives trailing spaces their own row outside any sentence", () => {
    const text = "Hello there.  ";
    const rows = buildCheckRows(text, [fix("trail", "local", 12, "  ", "", { category: "style" })]);
    expect(rows).toHaveLength(1);
    expect(rows[0].group).toBe(false);
    expect(rows[0].sentenceStart).toBe(12);
    expect(rows[0].sentenceEnd).toBe(14);
    expect(whitespaceActionLabel("  ", "")).toBe("Remove the extra spaces");
  });

  it("puts Learning items on the learning tab, in text order", () => {
    const text = "She go to work yesterday.";
    const rows = buildCheckRows(text, [
      fix("learn-work", "ai", 10, "work", "work", { origin: "learning", category: "expression", meaning: "job" }),
      fix("local-go", "local", 4, "go", "goes"),
    ]);
    expect(rows.map((r) => [r.id, r.tab])).toEqual([
      ["local-go", "checks"],
      ["learn-work", "learning"],
    ]);
  });
});

describe("fix all candidates", () => {
  it("applies local plain fixes left to right and skips AI, Learning, meaning and expression items", () => {
    const text = "She go to work yesterday.";
    const candidates = fixAllCandidates(text, [
      fix("local-go", "local", 4, "go", "goes"),
      fix("local-work", "local", 10, "work", "job", { meaningChange: true }),
      fix("ai-go", "ai", 4, "go", "went"),
      fix("learn", "ai", 4, "go", "go", { origin: "learning" }),
      fix("expr", "local", 15, "yesterday", "today", { category: "expression" }),
      fix("bad", "local", 0, "nope", "yes"),
    ]);
    expect(candidates.map((s) => s.id)).toEqual(["local-go"]);
  });

  it("never applies two fixes that overlap", () => {
    const text = "buyed a apple";
    const candidates = fixAllCandidates(text, [
      fix("first", "local", 0, "buyed a", "bought an"),
      fix("second", "local", 6, "a", "an"),
    ]);
    expect(candidates.map((s) => s.id)).toEqual(["first"]);
  });

  it("returns the five local fixes of the sample, which do not overlap", () => {
    expect(fixAllCandidates(sample.text, fixtureLocal())).toHaveLength(5);
  });

  it("sees only the local fixes that survive the merge of the sample", () => {
    const merged = mergeCheckSuggestions(sample.text, fixtureLocal(), fixtureModel());
    expect(fixAllCandidates(sample.text, merged).map((s) => s.id)).toEqual(["local-0-1", "local-2-1"]);
  });
});
