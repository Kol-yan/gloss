import { describe, expect, it } from "vitest";
import { buildPracticeHintSteps, buildStuckPracticeNote, hintStepLeaks, practiceHintLeaks, type PracticeHintData } from "@/server/practice/hints";
import { starterEntry } from "@/server/learning/starter";
import { countHints } from "../../eval/sim/practice-ladder/run";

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
      origin: "From an old root meaning loosen",
      morphology: "re- prefix plus a neutral base",
      collocations: ["address an issue", "handle a concern"],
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
      origin: "A historical note from an older language.",
      morphology: "A prefix joined to a neutral base",
      collocations: ["address an issue", "handle a concern"],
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

  it("drops placeholder clues instead of showing cleaned nonsense", () => {
    const data: PracticeHintData = {
      expression: "resolve",
      answer: "resolve",
      acceptedAnswers: ["resolve"],
      meaning: "find a solution to a problem",
      origin: null,
      morphology: "the answer (verb) + the answer (noun)",
      collocations: ["resolve an issue"],
      confusables: [],
      translation: null,
    };
    // The phrase is kept: only the word in it is hidden.
    expect(buildPracticeHintSteps(data)).toEqual(["Common phrases: \u2026 an issue"]);
    expect(practiceHintLeaks("Word structure: the answer (verb) + the answer (noun)", data)).toBe(true);
    expect(practiceHintLeaks("Word structure: ___ + ____", data)).toBe(true);
  });

  it("rejects a repeated task question before it can become a hint", () => {
    const data: PracticeHintData = {
      ...starterHintData("resolve"),
      question: "What does the expression mean in this situation?",
      sentence: "The team resolved the issue before lunch.",
    };
    expect(practiceHintLeaks(data.question!, data)).toBe(true);
    expect(practiceHintLeaks(data.sentence!, data)).toBe(true);
    expect(practiceHintLeaks("Common phrases: run an", {
      ...data, question: "run an", sentence: "",
    })).toBe(true);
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
      expression, meaning: "meaning", origin: null, morphology: "A plain base form",
      collocations: ["resolve an issue"], confusables: [], translation: null,
    })).toContain("structure");
    expect(buildStuckPracticeNote({
      expression, meaning: "meaning", origin: "From an older root meaning loosen", morphology: "a base form",
      collocations: ["resolve an issue"], confusables: ["solve"], translation: null,
    })).toContain("origin");
  });

  it("blocks first-letter disclosures of the target bottleneck", () => {
    const data: PracticeHintData = {
      expression: "bottleneck",
      answer: "bottleneck",
      acceptedAnswers: ["bottleneck"],
      meaning: "a point where progress is blocked",
      origin: "A historical compound note.",
      morphology: "A compound of two neutral parts.",
      collocations: ["address an issue"],
      confusables: [],
      translation: null,
    };
    expect(practiceHintLeaks("It starts with b", data)).toBe(true);
    expect(practiceHintLeaks("begins with the letter b", data)).toBe(true);
    expect(practiceHintLeaks("The word has 10 letters", data)).toBe(true);
    expect(practiceHintLeaks("First letter is B", data)).toBe(true);
    const hints = buildPracticeHintSteps({
      ...data,
      morphology: "It starts with b and has a neutral base",
    });
    expect(hints.join(" ")).not.toMatch(/starts with/i);
  });

  it("keeps safe structural clues that mention neither a first letter nor a count", () => {
    const data: PracticeHintData = {
      expression: "bottleneck",
      answer: "bottleneck",
      acceptedAnswers: ["bottleneck"],
      meaning: "a point where progress is blocked",
      origin: "From an older compound form.",
      morphology: "A compound of two neutral parts.",
      collocations: ["address an issue"],
      confusables: [],
      translation: null,
    };
    const hints = buildPracticeHintSteps(data);
    expect(hints.length).toBeGreaterThan(0);
    expect(hints.every((hint) => !practiceHintLeaks(hint, data))).toBe(true);
  });

  it("leads with the exercise's clue about meaning, not with grammar", () => {
    const data: PracticeHintData = { ...starterHintData("rule out"), clue: "Think of a doctor who is sure you do not have a cold." };
    const hints = buildPracticeHintSteps(data);
    expect(hints[0]).toBe("Think of a doctor who is sure you do not have a cold.");
    expect(hints.join(" ")).not.toContain("Word structure");
  });

  it("refuses a clue that gives the word or a secret meaning away, or is one label", () => {
    const base = { ...starterHintData("rule out"), collocations: [], morphology: null, meaningIsSecret: true };
    for (const clue of ["phrase", "You rule out a choice when it cannot work.", "You decide that something is impossible or not an option.", "It means that a choice cannot work here."]) {
      expect(buildPracticeHintSteps({ ...base, clue }), clue).toEqual([]);
    }
  });

  it("shows the word in a sentence when the task already shows the word and has no clue", () => {
    const base = { ...starterHintData("rule out"), collocations: [], meaningIsSecret: true, contextExample: "We cannot rule out a delay." };
    const hints = buildPracticeHintSteps(base);
    expect(hints).toEqual(["In a sentence: We cannot rule out a delay."]);
    expect(hintStepLeaks(hints[0], base)).toBe(false);
    // Not when the task itself quotes the same sentence.
    expect(buildPracticeHintSteps({ ...base, question: "Explain it. We cannot rule out a delay." }).join(" ")).not.toContain("In a sentence");
  });
});

describe("hints for a word the learner has to write", () => {
  const GAP = "\u2026";

  it("exist for every starter word, two for most, and never give it away", () => {
    for (const [kind, { steps, leaks }] of Object.entries(countHints())) {
      const total = steps.reduce((sum, count) => sum + count, 0);
      expect(total).toBeGreaterThanOrEqual(650);
      expect(steps[0], `${kind}: words without a hint`).toBe(0);
      expect(steps[2] + steps[3], `${kind}: words with two hints`).toBeGreaterThan(total / 2);
      expect(leaks, kind).toEqual([]);
    }
  });

  it("hide the word and its forms in phrases", () => {
    const data = { ...starterHintData("bottleneck"), collocations: ["a serious bottleneck", "two bottlenecks at work"] };
    expect(buildPracticeHintSteps(data).join(" ")).toContain(`Common phrases: a serious ${GAP}; two ${GAP} at work`);
  });

  it("drop only the phrase that repeats the task or says nothing", () => {
    const data = {
      ...starterHintData("bottleneck"), morphology: null, collocations: ["a serious bottleneck", "a bottleneck", "traffic bottleneck"],
      sentence: "The narrow bridge is a serious ___ every morning.",
    };
    expect(buildPracticeHintSteps(data)).toEqual([`Common phrases: traffic ${GAP}`]);
  });

  it("keep the origin when only the structure gives the word away", () => {
    const data = { ...starterHintData("bottleneck"), morphology: "bottle plus neck", origin: "Borrowed from an image of slow pouring.", collocations: [] };
    expect(buildPracticeHintSteps(data)).toEqual(["Origin: Borrowed from an image of slow pouring."]);
  });

  it("do not mistake the label of a hint for a part of the word", () => {
    // "Common" shares four letters with "recommend".
    expect(buildPracticeHintSteps(starterHintData("recommend")).join(" ")).toContain(`${GAP} a restaurant`);
  });

  it("quote the word where the task shows it, but not its secret meaning", () => {
    const data = {
      ...starterHintData("rule out"), answer: "decide that something is not possible", meaning: "decide that something is not possible",
      wordIsShown: true, meaningIsSecret: true, morphology: null, collocations: ["rule out a delay", "rule out what is not possible"],
    };
    const hints = buildPracticeHintSteps(data);
    expect(hints).toEqual(["Common phrases: rule out a delay"]);
    expect(hintStepLeaks(hints[0], data)).toBe(false);
  });
});
