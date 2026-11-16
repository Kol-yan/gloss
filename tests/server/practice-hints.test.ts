import { describe, expect, it } from "vitest";
import { buildPracticeHintSteps, buildStuckPracticeNote } from "@/server/practice/hints";
import { containsPhrase } from "@/server/practice/text";

describe("staged practice hints", () => {
  it("keeps one structural step, then common phrases, then the final English meaning", () => {
    const answer = "resolve";
    const hints = buildPracticeHintSteps({
      expression: answer,
      meaning: "to find a solution to a problem",
      origin: "From Latin resolvere, to loosen",
      morphology: "re- prefix plus solve base",
      collocations: ["resolve an issue", "resolve a concern"],
      confusables: ["solve"],
      translation: null,
    });
    expect(hints).toHaveLength(3);
    expect(hints[0]).toContain("Origin:");
    expect(hints[0]).toContain("Word structure:");
    expect(hints[1]).toContain("Common phrases:");
    expect(hints[2]).toContain("Meaning: to find a solution to a problem");
    expect(hints.every((hint) => !containsPhrase(hint, answer))).toBe(true);
  });

  it("shows the translated meaning as the final hint step after structural and phrase clues", () => {
    const hints = buildPracticeHintSteps({
      expression: "resolve",
      meaning: "to find a solution to a problem",
      origin: "From Latin resolvere, to loosen",
      morphology: "re- prefix plus solve base",
      collocations: ["resolve an issue"],
      confusables: ["solve"],
      translation: "encontrar una soluci\u00f3n a un problema",
    });
    expect(hints).toHaveLength(3);
    expect(hints[0]).toContain("Origin:");
    expect(hints[0]).toContain("Word structure:");
    expect(hints[1]).toContain("Common phrases:");
    expect(hints[2]).toBe("Meaning: encontrar una soluci\u00f3n a un problema");
    expect(hints.every((hint) => !containsPhrase(hint, "resolve"))).toBe(true);
  });

  it("keeps the three-stage order with sparse data and never exceeds three steps", () => {
    const base = {
      expression: "resolve",
      answer: "resolve",
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: null,
      collocations: [] as string[],
      confusables: [] as string[],
      translation: null as string | null,
    };
    expect(buildPracticeHintSteps({
      ...base,
      origin: "From Latin resolvere",
      collocations: ["resolve an issue"],
    })).toEqual([
      "Origin: From Latin resolvere",
      "Common phrases: ___ an issue",
      "Meaning: to find a solution to a problem",
    ]);
    expect(buildPracticeHintSteps({
      ...base,
      collocations: ["resolve an issue"],
    })).toEqual([
      "Common phrases: ___ an issue",
      "Meaning: to find a solution to a problem",
    ]);
    expect(buildPracticeHintSteps({
      ...base,
      morphology: "re- prefix plus solve base",
      translation: "encontrar una soluci\u00f3n",
    })).toEqual([
      "Word structure: re- prefix plus solve base",
      "Meaning: encontrar una soluci\u00f3n",
    ]);
  });

  it("falls back to a confusable clue when structural and phrase data are absent", () => {
    expect(buildPracticeHintSteps({
      expression: "resolve",
      answer: "resolve",
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: null,
      collocations: [],
      confusables: ["solve"],
      translation: null,
    })).toEqual([
      "Compare with: solve",
      "Meaning: to find a solution to a problem",
    ]);
  });

  it("provides no hint steps when real enrichment data is absent", () => {
    const hints = buildPracticeHintSteps({
      expression: "carry out",
      meaning: "",
      origin: null,
      morphology: null,
      collocations: [],
      confusables: [],
      translation: null,
    });
    expect(hints).toEqual([]);
  });

  it("does not echo the answer back as a meaning step", () => {
    const meaning = "to find a solution to a problem";
    expect(buildPracticeHintSteps({
      expression: "resolve",
      answer: meaning,
      meaning,
      origin: null,
      morphology: null,
      collocations: [],
      confusables: [],
      translation: null,
    })).toEqual([]);

    const withStructure = buildPracticeHintSteps({
      expression: "resolve",
      answer: meaning,
      meaning,
      origin: null,
      morphology: "re- prefix plus solve base",
      collocations: [],
      confusables: [],
      translation: null,
    });
    expect(withStructure).toEqual(["Word structure: re- prefix plus solve base"]);
  });

  it("drops a step that becomes only a redaction placeholder", () => {
    const hints = buildPracticeHintSteps({
      expression: "resolve",
      answer: "resolve",
      meaning: "",
      origin: null,
      morphology: null,
      collocations: ["resolve"],
      confusables: [],
      translation: null,
    });
    expect(hints).toEqual([]);
  });

  it.each([
    ["cloze", "resolve", "to find a solution to a problem", null],
    ["meaning recognition", "to find a solution to a problem", "to find a solution to a problem", "\u0440\u0435\u0448\u0430\u0442\u044c \u043f\u0440\u043e\u0431\u043b\u0435\u043c\u0443"],
    ["definition match", "resolve", "to find a solution to a problem", null],
    ["collocation fill", "resolve", "to find a solution to a problem", null],
    ["meaning to word", "resolve", "to find a solution to a problem", null],
    ["explain in own words", "resolve", "to find a solution to a problem", null],
    ["use in a sentence", "resolve", "to find a solution to a problem", null],
  ])("keeps the expected answer out of hints for %s tasks", (_task, answer, meaning, translation) => {
    const hints = buildPracticeHintSteps({
      expression: "resolve",
      answer,
      meaning,
      origin: "From Latin resolvere, to loosen",
      morphology: "re- prefix plus solve base",
      collocations: ["resolve an issue", "resolve a concern"],
      confusables: ["solve"],
      translation,
    });
    expect(hints.length).toBeLessThanOrEqual(3);
    expect(hints.every((hint) => !containsPhrase(hint, answer))).toBe(true);
    expect(hints.every((hint) => !containsPhrase(hint, "resolve"))).toBe(true);
  });

  it("uses stuck clues in origin, structure, confusable, collocation order without revealing the answer", () => {
    const expression = "resolve";
    const note = buildStuckPracticeNote({
      expression,
      meaning: "to find a solution to a problem",
      origin: null,
      morphology: null,
      collocations: ["resolve an issue"],
      confusables: ["solve"],
      translation: null,
    });
    expect(note).toContain("solve");
    expect(containsPhrase(note, expression)).toBe(false);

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
