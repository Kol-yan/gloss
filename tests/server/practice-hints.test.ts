import { describe, expect, it } from "vitest";
import { buildPracticeHintSteps, buildStuckPracticeNote, practiceHintLeaks, type PracticeHintData } from "@/server/practice/hints";
import { starterEntry } from "@/server/learning/starter";

function starterHintData(word: string, answerIsMeaning = false): PracticeHintData {
  const entry = starterEntry(word);
  if (!entry) throw new Error(`Missing starter entry: ${word}`);
  return {
    expression: entry.text,
    answer: answerIsMeaning ? entry.definition : entry.text,
    acceptedAnswers: answerIsMeaning ? null : [entry.text],
    meaning: entry.definition,
    origin: entry.origin ?? null,
    morphology: entry.morphology,
    collocations: entry.collocations,
    confusables: [],
    translation: null,
  };
}

describe("staged practice hints", () => {
  it("drops a structural paraphrase when the answer is the supplied meaning", () => {
    const data = starterHintData("give in", true);
    expect(data.answer).toBe(data.meaning);
    expect(practiceHintLeaks("Word structure: meaning yield to pressure", data)).toBe(true);
    const hints = buildPracticeHintSteps(data);
    expect(hints.join(" ")).not.toContain("yield to pressure");
    expect(hints.every((hint) => !practiceHintLeaks(hint, data))).toBe(true);
  });

  it("detects and redacts a target stem embedded inside another word", () => {
    const data = starterHintData("resolve");
    expect(practiceHintLeaks("Word structure: root solve", data)).toBe(true);
    const hints = buildPracticeHintSteps(data);
    expect(hints.join(" ")).not.toMatch(/\bsolve\b/i);
    expect(hints.every((hint) => !practiceHintLeaks(hint, data))).toBe(true);
  });

  it("keeps structural and phrase clues without adding the answer meaning or translation", () => {
    const data: PracticeHintData = {
      expression: "resolve",
      answer: "resolve",
      acceptedAnswers: ["resolve", "settle"],
      meaning: "to find a solution to a problem",
      origin: "From Latin resolvere, to loosen",
      morphology: "re- prefix plus solve base",
      collocations: ["resolve an issue", "settle a concern"],
      confusables: ["solve"],
      translation: "encontrar una soluci\u00f3n a un problema",
    };
    const hints = buildPracticeHintSteps(data);
    expect(hints).toHaveLength(2);
    expect(hints[0]).toContain("Origin:");
    expect(hints[0]).toContain("Word structure:");
    expect(hints[1]).toContain("Common phrases:");
    expect(hints.every((hint) => !practiceHintLeaks(hint, data))).toBe(true);
    expect(hints.join(" ")).not.toContain("encontrar una soluci");
    expect(hints.join(" ")).not.toContain("Meaning:");
  });

  it("keeps useful sparse clues and redacts accepted words and their stems", () => {
    const data: PracticeHintData = {
      expression: "resolve",
      answer: "resolve",
      acceptedAnswers: ["resolve", "settle"],
      meaning: "a solution to a problem",
      origin: "The resolving process can settle concerns.",
      morphology: "resolving plus settlement",
      collocations: ["resolve an issue", "settle a concern"],
      confusables: ["solution"],
      translation: null,
    };
    const hints = buildPracticeHintSteps(data);
    expect(hints.length).toBeGreaterThan(0);
    expect(hints.every((hint) => !practiceHintLeaks(hint, data))).toBe(true);
    expect(practiceHintLeaks("The resolving process is useful.", data)).toBe(true);
  });

  it("uses a confusable clue only when no structure or phrase data exists", () => {
    const data: PracticeHintData = {
      expression: "resolve",
      answer: "resolve",
      acceptedAnswers: ["resolve"],
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: null,
      collocations: [],
      confusables: ["calculate"],
      translation: null,
    };
    expect(buildPracticeHintSteps(data)).toEqual(["Compare with: calculate"]);
  });

  it("provides no hint steps when real enrichment data is absent", () => {
    expect(buildPracticeHintSteps({
      expression: "carry out",
      meaning: "",
      origin: null,
      morphology: null,
      collocations: [],
      confusables: [],
      translation: null,
    })).toEqual([]);
  });

  it("finds zero answer, accepted word, four-letter stem, or translation leaks in 200 simulated tasks", () => {
    let leaked = 0;
    let simulated = 0;
    for (let index = 0; index < 200; index += 1) {
      const answer = `vocabulary${index}`;
      const accepted = `lexeme${index}`;
      const data: PracticeHintData = index === 0
        ? starterHintData("give in", true)
        : index === 1
          ? starterHintData("resolve")
          : {
            expression: answer,
            answer,
            acceptedAnswers: [answer, accepted],
            meaning: "a short English definition",
            origin: `The ${answer} entry has a historical origin.`,
            morphology: `A common ${accepted} structure is recorded here.`,
            collocations: [`${answer} in a sentence`, `${accepted} in a phrase`],
            confusables: [`${answer}d`, `un${accepted}`],
            translation: `traduccion ${index}`,
          };
      simulated += 1;
      for (const hint of buildPracticeHintSteps(data)) {
        if (practiceHintLeaks(hint, data)) leaked += 1;
      }
    }
    expect(simulated).toBe(200);
    expect(leaked).toBe(0);
  });

  it("uses safe origin, structure, confusable, or collocation clues for stuck notes", () => {
    const expression = "resolve";
    const note = buildStuckPracticeNote({
      expression,
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: null,
      collocations: ["resolve an issue"],
      confusables: ["calculate"],
      translation: null,
    });
    expect(note).toContain("calculate");
    expect(note.toLocaleLowerCase()).not.toContain(expression);

    expect(buildStuckPracticeNote({
      expression, meaning: "meaning", origin: null, morphology: null,
      collocations: ["resolve an issue"], confusables: [], translation: null,
    })).toContain("common phrase");
    expect(buildStuckPracticeNote({
      expression, meaning: "meaning", origin: "From Latin solvere", morphology: "a base form",
      collocations: ["resolve an issue"], confusables: ["solve"], translation: null,
    })).toContain("origin");
  });
});
