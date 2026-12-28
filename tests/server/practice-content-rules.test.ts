import { describe, expect, it } from "vitest";
import { starterEntry, starterSet } from "@/server/learning/starter";
import { gapHasContext, givesMeaningAway } from "@/server/practice/content-rules";
import { inspectBundle, practicePoolSchema } from "@/server/practice/exercise-pool";
import { curatedExampleFor } from "@/server/practice/senses";
import { standInTasks } from "@/server/practice/stand-in";
import { containsPhrase, containsPhraseForm, normalizeForMatch } from "@/server/practice/text";

const SEND = "make something go to another place";

describe("sentences that give the answer away", () => {
  it("finds a definition in place of a use, with or without quotes", () => {
    for (const bad of [
      "The word 'send' means to make something go to another place.",
      "\u201CSend\u201D means to make something go to another place.",
      "To send is when you make something go somewhere.",
      "In English, the verb send is very common in offices.",
      "I made the box go to another place, so I had to send it.",
    ]) expect(givesMeaningAway(bad, "send", SEND), bad).toBe(true);
    expect(givesMeaningAway("___ means to make something go to another place.", "send", SEND)).toBe(true);
  });

  it("keeps ordinary sentences", () => {
    for (const good of ["Please send me the photos from the trip.", "I will send the box to my sister tomorrow.", "Can you ___ the report before lunch?"]) {
      expect(givesMeaningAway(good, "send", SEND), good).toBe(false);
    }
  });

  it("keeps the curated examples: the rule does not fire on good writing", () => {
    const entries = [...starterSet().byText.values()];
    const refused = entries.filter((entry) => givesMeaningAway(entry.example, entry.text, entry.definition));
    expect(refused.length / entries.length, refused.map((entry) => `${entry.text}: ${entry.example}`).join("\n")).toBeLessThan(0.03);
  });
});

describe("gaps that anything fits", () => {
  it("needs a situation around the gap", () => {
    for (const bad of ["You say, \"You should ___.\"", "She said they would ___ it.", "I think we can ___ this."]) {
      expect(gapHasContext(bad), bad).toBe(false);
    }
    for (const good of ["My phone battery is at 2%, so it will ___ soon.", "We need to ___ the billing issue before Friday."]) {
      expect(gapHasContext(good), good).toBe(true);
    }
  });
});

describe("a reply for one rung", () => {
  const reply = (exercises: unknown[]) => JSON.stringify({ exercises, wordData: {} });

  it("puts the answer among the options and drops both kinds of bad task", () => {
    const wrongOptions = ["keep something in a safe place", "look at something very carefully", "take something away from someone"];
    const read = inspectBundle(reply([
      { sentence: "The word 'send' means to make something go to another place.", wrongOptions, hint: "" },
      { sentence: "Please send me the photos from the trip.", wrongOptions, hint: "" },
    ]), "send", SEND, new Set(), 1);
    expect(read.rejections).toEqual([{ index: 0, reason: "gives_meaning_away" }]);
    expect(read.accepted[0]).toMatchObject({ rung: 1, answer: SEND, options: [SEND, ...wrongOptions] });

    const gaps = inspectBundle(reply([
      { sentence: "You say, \"You should ___.\"", wrongOptions: ["break", "sleep", "sing"], hint: "" },
      { sentence: "Can you ___ the report to the client before lunch?", wrongOptions: ["break", "sleep", "sing"], hint: "" },
    ]), "send", SEND, new Set(), 3);
    expect(gaps.rejections).toEqual([{ index: 0, reason: "gap_without_context" }]);
    expect(gaps.accepted[0]).toMatchObject({ rung: 3, answer: "send" });
  });

  it("asks only for what the app cannot fill in", () => {
    for (const rung of [1, 2, 3, 4] as const) {
      const item = practicePoolSchema(rung).schema.properties.exercises.items;
      expect(item.required).not.toContain("answer");
      expect(item.required).not.toContain("prompt");
    }
  });
});

describe("tasks built without a model", () => {
  // Every seventh word: all kinds of entries, in a second.
  const entries = [...starterSet().byText.values()].filter((_, index) => index % 7 === 0);

  // Builds tasks for a seventh of the starter words: over 5 s on a busy machine.
  it("has one right answer for each starter word, and never shows it", { timeout: 20_000 }, () => {
    for (const entry of entries) {
      const tasks = standInTasks({ expressionId: `id-${entry.text}`, target: entry.text, meaning: entry.definition, taskType: "cloze" });
      for (const { taskType, exercise } of tasks.filter((task) => task.exercise.options)) {
        const options = exercise.options!.map(normalizeForMatch);
        expect(new Set(options).size, entry.text).toBe(4);
        expect(options.filter((option) => option === normalizeForMatch(exercise.answer)), entry.text).toHaveLength(1);
        if (taskType === "definition_match") expect(containsPhrase(exercise.sentence, entry.text), entry.text).toBe(false);
        else expect(containsPhraseForm(exercise.sentence, entry.text), entry.text).toBe(true);
      }
    }
    const withChoice = entries.filter((entry) => standInTasks({
      expressionId: "x", target: entry.text, meaning: entry.definition, taskType: "cloze",
    })[0].exercise.options);
    // A word met for the first time never starts with a free answer.
    expect(withChoice.length).toBe(entries.length);
  });

  it("asks for the meaning also when the example uses another form of the word", () => {
    const entry = starterEntry("look for")!;
    expect(containsPhrase(entry.example, entry.text)).toBe(false);
    for (const { text, definition } of entries) {
      const kinds = standInTasks({ expressionId: "x", target: text, meaning: definition, taskType: "meaning_recognition" }).map((task) => task.taskType);
      expect(kinds.slice(0, 2), text).toEqual(["meaning_recognition", "definition_match"]);
    }
  });

  it("never offers a word whose meaning is as good as the right one", () => {
    for (const entry of entries) {
      const close = (entry.confusables ?? []).flatMap((text) => [text, starterEntry(text)!.definition]);
      const options = standInTasks({ expressionId: "x", target: entry.text, meaning: entry.definition, taskType: "cloze" })
        .flatMap((task) => task.exercise.options ?? []);
      expect(options.filter((option) => close.includes(option)), entry.text).toEqual([]);
    }
  });

  it("keeps a task in the learner's own words, and asks for one when there is no meaning yet", () => {
    const kinds = (taskType: "use_in_sentence" | "cloze", meaning: string) =>
      standInTasks({ expressionId: "x", target: "send", meaning, taskType }).map((task) => task.taskType);
    expect(kinds("use_in_sentence", SEND)).toEqual(["use_in_sentence"]);
    expect(kinds("cloze", "")).toEqual(["define_in_own_words"]);
  });

  it("puts another kind of task before the one the word had last time", () => {
    const first = (lastTaskType: "definition_match" | "meaning_recognition") => standInTasks({
      expressionId: "x", target: "polite", meaning: starterEntry("polite")!.definition, taskType: "cloze", lastTaskType,
    })[0].taskType;
    expect(first("definition_match")).toBe("meaning_recognition");
    expect(first("meaning_recognition")).toBe("definition_match");
  });

  it("never shows a curated example of another meaning", () => {
    expect(curatedExampleFor("go off", "start ringing suddenly")).toMatch(/alarm/i);
    expect(curatedExampleFor("go off", "leave without telling anybody")).toBeNull();
  });
});
