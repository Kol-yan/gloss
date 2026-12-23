import { describe, expect, it } from "vitest";
import { pickWords, isBelowLevelTransparentSeed } from "@/server/learning/priority/scheduler";
import { choosePracticeTask } from "@/server/practice/pedagogy";
import { hasAmbiguousDefinitionOptions, hasAmbiguousChoiceOptions, parseBundle, isDefinitionalExampleText, senseContextIsValid, hintIsUseless } from "@/server/practice/exercise-pool";
import { softOpening } from "@/server/practice/sessions";
import { isDefinitionalExample } from "@/server/practice/sessions";
import { exampleSegments } from "@/components/practice-session";
import { starterEntry } from "@/server/learning/starter";
import type { StoredWord } from "@/server/learning/priority/types";

function word(over: Partial<StoredWord>): StoredWord {
  return {
    expressionId: "w1", learnerId: "l1", text: "wait for", normalized: "wait for",
    source: "starter", level: "B1", status: "learning", band: "core", rung: 1,
    productiveAnswers: 0, realUseCount: 0, realUseDocuments: 0, realUseDays: 0, realUseLastAt: null,
    wordCheckAnswer: null, consecutiveErrors: 0, answers: 0, correctAnswers: 0,
    deepKnown: 0, bland: 0, lastPracticedAt: null, nextAt: null, introducedOn: null,
    createdAt: "2026-11-01T00:00:00.000Z", transparent: true, ...over,
  };
}
const NOW = new Date("2026-11-04T09:00:00.000Z");

describe("transparent seed filtering (wave119 L)", () => {
  it("excludes brand-new B1 transparent seeds for B2/C1 but keeps saved/due", () => {
    expect(isBelowLevelTransparentSeed(word({}), "B2")).toBe(true);
    expect(isBelowLevelTransparentSeed(word({}), "C1")).toBe(true);
    expect(isBelowLevelTransparentSeed(word({}), "B1")).toBe(false);
    expect(isBelowLevelTransparentSeed(word({ answers: 2 }), "B2")).toBe(false);
    expect(isBelowLevelTransparentSeed(word({ source: "saved", savedByUser: true }), "B2")).toBe(false);
    const picked = pickWords({ words: [word({}), word({ expressionId: "w2", text: "dwell on", normalized: "dwell on", transparent: false, level: "C1" })], brandNewToday: 0, accuracy: null, now: NOW, learnerLevel: "C1", size: 8 });
    expect(picked.map((w) => w.text)).not.toContain("wait for");
  });
  it("routes transparent to use_in_sentence at allowed level", () => {
    expect(choosePracticeTask({ repetitions: 0, familiarity: null, reaction: null, status: "learning", hasCollocations: true, recent: [], transparent: true }).taskType).toBe("use_in_sentence");
  });
});

describe("senses (wave119 L)", () => {
  it("go off / reflect carry distinct senses; in the meantime gloss is the agreed one", () => {
    const go = starterEntry("go off"); expect(go?.senses?.map((s) => s.id)).toEqual(["ring", "explode", "spoil", "power-off"]);
    const ref = starterEntry("reflect"); expect(ref?.senses?.map((s) => s.id)).toContain("mirror");
    const mt = starterEntry("in the meantime"); expect(mt?.definition).toBe("during the time before something else happens");
    expect(starterEntry("wait for")?.transparent).toBe(true);
    expect(starterEntry("talk about")?.transparent).toBe(true);
  });
});

describe("curated My words path senses (wave119 L attempt 3)", () => {
  it("otherSensesFor/contextualMeaning pin one sense and list the rest; old words yield undefined", async () => {
    const { otherSensesFor, contextualMeaning } = await import("@/server/practice/senses");
    const ring = otherSensesFor("go off", starterEntry("go off")!.senses![0].gloss);
    expect(ring).toBeTruthy();
    expect(ring!.join(" ")).toContain("explode");
    expect(ring!.join(" ")).toContain("unsafe to eat");
    const ctx = contextualMeaning("go off", starterEntry("go off")!.senses![0].gloss);
    expect(ctx).toContain("only this sense");
    expect(otherSensesFor("focus", "concentrate on something")).toBeUndefined();
    expect(contextualMeaning("focus", "concentrate on something")).toBe("concentrate on something");
  });
  it("Evaluation contract carries optional otherSenses for the curated path", async () => {
    const { Evaluation } = await import("@/shared/contracts");
    const base = { attemptId: "a", target: "go off", verdict: "used_well", message: "ok", correction: null, targetUsed: true, transcriptEdited: false, nextPracticeLabel: null, retryAttemptId: null };
    expect(Evaluation.parse({ ...base, otherSenses: ["explode"] }).otherSenses).toEqual(["explode"]);
    expect(Evaluation.parse(base).otherSenses).toBeUndefined();
  });
});

describe("example safety (wave119 L)", () => {
  it("rejects definitional examples, keeps valid sentences containing means", () => {
    expect(isDefinitionalExample("Wait for means to stay until someone arrives.", "wait for")).toBe(true);
    expect(isDefinitionalExampleText("To wait for someone means to stay.", "wait for")).toBe(true);
    expect(isDefinitionalExample("Waiting for you means a lot to me.", "wait for")).toBe(false);
    expect(isDefinitionalExample("The result means we waited for nothing.", "wait for")).toBe(false);
  });
  it("segments highlight without raw asterisks", () => {
    const segs = exampleSegments("*wait for* the bus.", "wait for");
    expect(segs.some((s) => s.target)).toBe(true);
    expect(segs.map((s) => s.text).join("")).toBe("wait for the bus.");
  });
});

describe("choice ambiguity find out / look up (wave119 L)", () => {
  it("detects the reported ambiguous definition set", () => {
    expect(hasAmbiguousDefinitionOptions("To learn a fact you did not know", ["find out", "look up", "guess", "ignore"], "find out")).toBe(true);
    expect(hasAmbiguousDefinitionOptions("To learn a fact you did not know", ["find out", "guess", "ignore", "forget"], "find out")).toBe(false);
  });
  it("parseBundle rejects a rung-2 bundle built on that ambiguous set", () => {
    const ex = (rung: number, extra: object) => ({ rung, sentence: rung === 2 ? "To learn a fact you did not know" : rung === 1 ? "She will find out tomorrow." : rung === 3 ? "She will ___ tomorrow." : "She will ___ tomorrow.", context: rung === 4 ? "A situation where learning a new fact matters here." : "", prompt: "Choose.", options: rung === 1 ? ["learn a fact you did not know", "guess a fact", "forget a fact quickly", "hide a fact away"] : rung === 4 ? null : ["find out", "look up", "guess", "ignore"], acceptedAnswers: rung === 4 ? ["find out"] : null, fillAnswers: rung === 4 ? ["find out"] : null, answer: rung === 1 ? "learn a fact you did not know" : "find out", hint: "Think about facts.", example: "She will find out tomorrow.", ...extra });
    const bundle = JSON.stringify({ wordData: { origin: "", morphology: "", partOfSpeech: "phrasal verb", collocations: [], confusables: [], translation: "" }, exercises: [ex(1, {}), ex(2, {}), ex(3, {}), ex(4, {})] });
    // rung2 rejected -> fewer items; with only these 4 the bundle is unusable, triggering bounded retry/fallback in caller
    expect(parseBundle(bundle, "find out", "learn a fact you did not know", new Set())?.exercises.some((e) => e.rung === 2)).not.toBe(true);
  });
});

describe("choice ambiguity beyond find out/look up (wave119 L review)", () => {
  it("rejects synonym rivals for definitions and completed gaps", () => {
    expect(hasAmbiguousChoiceOptions({ sentence: "To invent a story that is not true", options: ["make up", "invent", "tell", "hide"], answer: "make up" })).toBe(true);
    expect(hasAmbiguousChoiceOptions({ sentence: "They decided to put off the meeting until tomorrow.", options: ["put off", "postpone", "keep", "cancel"], answer: "put off" })).toBe(true);
    expect(hasAmbiguousChoiceOptions({ sentence: "The police will look into the problem carefully.", options: ["look into", "investigate", "ignore", "hide"], answer: "look into" })).toBe(true);
    expect(hasAmbiguousChoiceOptions({ sentence: "To invent a story that is not true", options: ["make up", "tell", "hide", "repeat"], answer: "make up" })).toBe(false);
  });
  it("keeps sense sets distinct and routed soft opening preserves use_in_sentence", () => {
    const go = starterEntry("go off")!;
    expect(go.senses!.map((s) => s.example)).toContain("The milk went off in the warm kitchen.");
    expect(go.senses!.map((s) => s.example)).toContain("The lights went off during the storm.");
    const lesson = softOpening([{ row: { routed: true, task: { taskType: "use_in_sentence", rung: 4, stuck: false }, choice: { correctAnswers: 0 }, word: {} } as never, taskType: "use_in_sentence" }]);
    expect(lesson[0].taskType).toBe("use_in_sentence");
  });
});

describe("general level policy (wave123 L)", () => {
  const reported = ["of course", "wait for", "how many", "how much", "all right"];
  const extraBasic = ["thank you", "hold on"];
  it("excludes untouched below-level seeds for B2/C1 without any exception list, keeps them at their level", () => {
    for (const text of [...reported, ...extraBasic]) {
      const entry = starterEntry(text)!;
      expect(entry, text).toBeTruthy();
      const w = word({ text, normalized: text, level: entry.level, transparent: entry.transparent ?? false, band: entry.band });
      expect(isBelowLevelTransparentSeed(w, "C1"), text).toBe(true);
      // One level below and opaque stays eligible (consolidation); a base
      // phrase whose meaning needs no teaching is already too basic for B2.
      if (reported.includes(text)) expect(entry.transparent, text).toBe(true);
      expect(isBelowLevelTransparentSeed(w, "B2"), text).toBe(entry.transparent === true || entry.level === "A2");
      expect(isBelowLevelTransparentSeed(w, entry.level), text).toBe(false);
      expect(isBelowLevelTransparentSeed({ ...w, answers: 1 }, "C1"), text).toBe(false);
      expect(isBelowLevelTransparentSeed({ ...w, savedByUser: true }, "C1"), text).toBe(false);
    }
  });
  it("keeps a useful expression at its own level in the new queue", () => {
    const entry = starterEntry("in the meantime")!;
    expect(entry.level).toBe("C1");
    const w = word({ text: entry.text, normalized: entry.text, level: entry.level, transparent: false, band: entry.band });
    expect(isBelowLevelTransparentSeed(w, "C1")).toBe(false);
    const picked = pickWords({ words: [w], brandNewToday: 0, accuracy: null, now: NOW, learnerLevel: "C1", size: 8 });
    expect(picked.map((x) => x.text)).toContain("in the meantime");
  });
  it("already-queued below-level seeds are bypassed, not deleted (pickWords is read-only)", () => {
    const w = word({ text: "of course", normalized: "of course", level: "B1", transparent: false });
    const before = { ...w };
    const picked = pickWords({ words: [w], brandNewToday: 0, accuracy: null, now: NOW, learnerLevel: "C1", size: 8 });
    expect(picked).toEqual([]);
    expect(w).toEqual(before);
  });
});

describe("polysemous sense context and hint validation (wave123 L)", () => {
  it("go on carries senses; a separate unambiguous context sentence is required", () => {
    const go = starterEntry("go on")!;
    expect(go.senses?.map((x) => x.id)).toEqual(["continue", "happen", "proceed-encourage"]);
    const meaning = go.senses![0].gloss;
    expect(senseContextIsValid("go on", meaning, "Please go on with the story; we are listening.")).toBe(true);
    expect(senseContextIsValid("go on", meaning, "The meeting went on for almost two hours.")).toBe(false);
    expect(senseContextIsValid("go on", meaning, "")).toBe(false);
    expect(senseContextIsValid("go on", meaning, null)).toBe(false);
    expect(senseContextIsValid("go on", meaning, "The meeting will go on for almost two hours." as unknown as string)).toBe(false);
    expect(senseContextIsValid("go on", meaning, 123 as unknown as string)).toBe(false);
    expect(senseContextIsValid("go on", meaning, [] as unknown as string)).toBe(false);
    expect(senseContextIsValid("go on", meaning, {} as unknown as string)).toBe(false);
    // The matching sense still passes with its own context.
    const happen = go.senses![1].gloss;
    expect(senseContextIsValid("go on", happen, "The meeting will go on for almost two hours.")).toBe(true);
  });
  it("keeps good sentences that share no words with the dictionary wording, in any form of the word", () => {
    const ring = starterEntry("go off")!.definition;
    for (const good of ["My phone will go off during the film, I am sure.", "The smoke detector went off at midnight.", "Her watch goes off every hour.", "The kitchen timer will go off in five minutes.", "His phone went off at the station."]) {
      expect(senseContextIsValid("go off", ring, good), good).toBe(true);
    }
    for (const other of ["The milk will go off if you leave it out.", "The bomb went off near the old station.", "All the lights went off during the storm."]) {
      expect(senseContextIsValid("go off", ring, other), other).toBe(false);
    }
    expect(senseContextIsValid("reflect", starterEntry("reflect")!.definition, "He often reflects on his childhood during winter evenings.")).toBe(true);
    expect(senseContextIsValid("reflect", starterEntry("reflect")!.definition, "The sun reflected in the still water.")).toBe(false);
    // The practised word in the past tense is not evidence for another sense.
    for (const sentence of ["After the ceremony, she reflected on the memories.", "He reflected on the mistakes he made during the trip.", "She reflected on the conversation she had yesterday."]) {
      expect(senseContextIsValid("reflect", starterEntry("reflect")!.definition, sentence), sentence).toBe(true);
    }
  });
  it("useless and answer-revealing hints are dropped without losing the exercise, substantive hints kept", () => {
    expect(hintIsUseless("phrase")).toBe(true);
    expect(hintIsUseless("A phrasal verb")).toBe(true);
    const mk = (hint: string) => {
      const ex = (rung: number) => ({ rung, sentence: rung === 1 ? "She will find out tomorrow." : rung === 2 ? "To learn a fact you did not know" : rung === 3 ? "She will ___ tomorrow." : "He will ___ tomorrow morning.", senseContext: "She will find out tomorrow.", context: rung === 4 ? "A situation where learning a new fact matters here." : "", prompt: "Choose.", options: rung === 1 ? ["learn a fact you did not know", "guess a fact", "forget a fact quickly", "hide a fact away"] : rung === 4 ? null : ["find out", "guess", "ignore", "forget"], acceptedAnswers: rung === 4 ? ["find out"] : null, fillAnswers: rung === 4 ? ["find out"] : null, answer: rung === 1 ? "learn a fact you did not know" : "find out", hint, example: "She will find out tomorrow." });
      return JSON.stringify({ wordData: { origin: "", morphology: "", partOfSpeech: "phrasal verb", collocations: [], confusables: [], translation: "" }, exercises: [ex(1), ex(2), ex(3), ex(4)] });
    };
    const hintsOf = (hint: string) => parseBundle(mk(hint), "find out", "learn a fact you did not know", new Set())?.exercises.map((e) => e.hint);
    expect(hintsOf("find out")).toEqual(["", "", "", ""]);
    // Non-string senseContext must drop the item, never throw.
    const badType = mk("Think about discovering something new.").replace('"She will find out tomorrow."', '123');
    expect(() => parseBundle(badType, "find out", "learn a fact you did not know", new Set())).not.toThrow();
    // Wrong-sense context for go on (continue shown, happen context) rejected at bundle level.
    const goMk = (senseContext: unknown) => {
      const ex = (rung: number) => ({ rung, sentence: rung === 1 ? "Please go on with the story now." : rung === 2 ? "continue doing something after a pause" : rung === 3 ? "Please ___ with the story now." : "Please ___ with the story now.", senseContext, context: rung === 4 ? "A situation where continuing matters here." : "", prompt: "Choose.", options: rung === 1 ? ["continue doing something after a pause","stop talking completely now","leave the room quietly now","begin again from the start"] : rung === 4 ? null : ["go on","leave","begin","finish"], acceptedAnswers: rung === 4 ? ["go on"] : null, fillAnswers: rung === 4 ? ["go on"] : null, answer: rung === 1 ? "continue doing something after a pause" : "go on", hint: "Recall proceeding after a pause.", example: "Please go on with the story now." });
      return JSON.stringify({ wordData: { origin: "", morphology: "", partOfSpeech: "phrasal verb", collocations: [], confusables: [], translation: "" }, exercises: [ex(1), ex(2), ex(3), ex(4)] });
    };
    expect(parseBundle(goMk("The meeting will go on for almost two hours."), "go on", "continue doing something after a pause", new Set())).toBeNull();
    expect(() => parseBundle(goMk(123), "go on", "continue doing something after a pause", new Set())).not.toThrow();
    expect(parseBundle(goMk(123), "go on", "continue doing something after a pause", new Set())).toBeNull();
    expect(hintsOf("phrase")).toEqual(["", "", "", ""]);
    const ok = parseBundle(mk("Think about discovering something new."), "find out", "learn a fact you did not know", new Set());
    expect(ok?.exercises.length).toBeGreaterThanOrEqual(4);
    expect(ok?.exercises.every((e) => e.hint === "Think about discovering something new.")).toBe(true);
  });
});
