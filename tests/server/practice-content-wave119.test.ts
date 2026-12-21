import { describe, expect, it } from "vitest";
import { pickWords, isBelowLevelTransparentSeed } from "@/server/learning/priority/scheduler";
import { choosePracticeTask } from "@/server/practice/pedagogy";
import { hasAmbiguousDefinitionOptions, hasAmbiguousChoiceOptions, parseBundle, isDefinitionalExampleText } from "@/server/practice/exercise-pool";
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
