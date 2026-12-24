import { describe, expect, it } from "vitest";
import { starterEntry, starterSet } from "@/server/learning/starter";
import { meaningsOverlap } from "@/server/practice/content-rules";
import { gapNeedsVerbEnding, inspectBundle, WRONG_OPTIONS_WRITTEN } from "@/server/practice/exercise-pool";
import { buildPracticeHintSteps, practiceHintLeaks, type PracticeHintData } from "@/server/practice/hints";
import { spareExpressions } from "@/server/practice/stand-in";
import { leaksExpression, templateSituation } from "@/server/practice/situation";
import { containsPhraseForm, phraseRanges, revealsPhrase } from "@/server/practice/text";

const reply = (exercises: unknown[]) => JSON.stringify({ exercises, wordData: {} });
const read = (exercises: unknown[], expression: string, meaning: string, rung: 1 | 2 | 3 | 4) =>
  inspectBundle(reply(exercises), expression, meaning, new Set(), rung);

describe("a text that shows the hidden word", () => {
  it.each([
    ["come up", "A last-minute invitation to a concert came up."],
    ["wake up", "She woke up before the alarm."],
    ["wake up", "Nobody had woken up yet."],
    ["pay off", "He paid off the loan in May."],
    ["turn down", "They turned the offer down."],
    ["turn on", "Please turn it on."],
    ["put off", "We are putting off the trip."],
    ["take part in", "The whole class took part."],
    ["give it a shot", "He gave it a shot."],
    ["lay off", "The factory laid off ten workers."],
    ["overtake", "A bus overtook us."],
    ["measure", "The measurements were wrong."],
    ["preserve", "The preservation of the bridge took years."],
    ["constant", "The phone rang constantly."],
  ])("finds %s in: %s", (word, text) => {
    expect(revealsPhrase(text, word)).toBe(true);
    expect(leaksExpression(text, word)).toBe(true);
  });

  it.each([
    ["come up", "My sister suddenly called with a spare concert ticket."],
    ["turn on", "At the turn, go straight on."],
    ["turn on", "Turn the page. Now go on."],
    ["go on", "They go home on Saturdays."],
    ["share", "The knife is sharp."],
    ["store", "It was a long story."],
    ["take part in", "Take the map with you."],
  ])("does not find %s in: %s", (word, text) => {
    expect(revealsPhrase(text, word)).toBe(false);
  });

  it("marks the form that stands in the sentence", () => {
    const text = "She woke up at six.";
    expect(phraseRanges(text, "wake up").map(({ start, end }) => text.slice(start, end))).toEqual(["woke up"]);
  });

  it("knows the form each curated example uses, and no curated definition shows its word", () => {
    for (const entry of starterSet().byText.values()) {
      expect(containsPhraseForm(entry.example, entry.text), entry.text).toBe(true);
      expect(revealsPhrase(entry.definition, entry.text), entry.text).toBe(false);
      expect(leaksExpression(templateSituation(entry.text), entry.text), entry.text).toBe(false);
    }
  });
});

describe("a generated task", () => {
  it("is dropped when its situation or its sentence shows another form of the word", () => {
    const item = { acceptedAnswers: ["come up"], fillAnswers: ["come up"], hint: "", sentence: "A question about the budget may ___ at the meeting." };
    const { accepted, rejections } = read([
      { ...item, context: "I was planning my weekend, and a last-minute invitation to a concert came up." },
      { ...item, context: "I had planned a quiet evening, but my sister suddenly called with a spare ticket." },
      { ...item, context: "A colleague is ill, so your plan for Friday changes.", sentence: "Something came up today, and more may ___ tomorrow." },
    ], "come up", "appear or happen without much warning", 4);
    expect(rejections).toEqual([{ index: 0, reason: "shows_answer" }, { index: 2, reason: "shows_answer" }]);
    expect(accepted).toHaveLength(1);
  });

  const gap = { sentence: "It is getting dark, so please ___ the lamp so that I can read.", hint: "" };

  it("keeps its spare wrong options", () => {
    const wrongOptions = ["turn off", "put away", "give back", "move back", "hand in"];
    expect(wrongOptions).toHaveLength(WRONG_OPTIONS_WRITTEN);
    expect(read([{ ...gap, wrongOptions }], "turn on", "start a device or light", 3).accepted[0].options).toEqual(["turn on", ...wrongOptions]);
  });

  it("loses a bad option, not the task, while three good ones are left", () => {
    const wrongOptions = ["turn off", "Turn on", "turn off", "", "give back", "hand in"];
    expect(read([{ ...gap, wrongOptions }], "turn on", "start a device or light", 3).accepted[0].options)
      .toEqual(["turn on", "turn off", "give back", "hand in"]);
    expect(read([{ ...gap, wrongOptions: wrongOptions.slice(0, 5) }], "turn on", "start a device or light", 3).rejections)
      .toEqual([{ index: 0, reason: "options" }]);
  });
});

describe("a long saved phrase", () => {
  it("full of irregular verbs is matched without trying every mix of forms", () => {
    const phrase = Array.from({ length: 30 }, () => "go come take").join(" ");
    expect(containsPhraseForm("They went home.", phrase)).toBe(false);
    expect(containsPhraseForm(`They ${phrase} again.`, phrase)).toBe(true);
    expect(phraseRanges(`They ${phrase} again.`, phrase)).toHaveLength(1);
  });

  it("still has the forms of its first verbs", () => {
    expect(containsPhraseForm("They came and went all day.", "come and go")).toBe(true);
  });
});

describe("wrong meanings", () => {
  const meaning = "accept something as true without checking it first";
  const optionsFor = (wrongOptions: string[]) =>
    read([{ sentence: "She assumes the oven is hot enough for the cake.", wrongOptions, hint: "" }], "assume", meaning, 1);

  it("take the form of the right one, so the form does not mark it", () => {
    expect(optionsFor(["watches the thermometer for a few minutes", "carries the cake to another oven", "organizes the kitchen before the guests arrive"]).accepted[0].options)
      .toEqual([meaning, "watch the thermometer for a few minutes", "carry the cake to another oven", "organize the kitchen before the guests arrive"]);
  });

  it("in the past tense are left out", () => {
    expect(optionsFor(["checked the temperature with a thermometer", "thought about the recipe for a while", "ask somebody for proof of it"]).rejections)
      .toEqual([{ index: 0, reason: "rung1_frame" }]);
  });
});

describe("a situation with a bad fill-in sentence", () => {
  const item = {
    context: "Emma was reading in the library when her phone suddenly rang out loud.", sentence: "The alarm ___ at six every morning.",
    acceptedAnswers: ["go off"], fillAnswers: ["go off"], hint: "",
  };
  const inspect = (needsGap: boolean, context = item.context) =>
    inspectBundle(reply([{ ...item, context }]), "go off", "start ringing suddenly", new Set(), 4, needsGap);

  it("is kept for a task that shows only the situation", () => {
    expect(inspect(true).rejections).toEqual([{ index: 0, reason: "verb_ending" }]);
    expect(inspect(false).accepted[0]).toMatchObject({ context: item.context, sentence: item.context, fillAnswers: [], example: "" });
  });

  it("still has to hide the word and keep to its meaning", () => {
    expect(inspect(false, "Emma was reading when her phone went off.").rejections).toEqual([{ index: 0, reason: "shows_answer" }]);
    expect(inspect(false, "The milk stood in the warm kitchen and became unsafe to eat.").rejections).toEqual([{ index: 0, reason: "sense_context" }]);
  });
});

describe("spare expressions", () => {
  it("are of the same kind and never mean the same", () => {
    const spares = spareExpressions({ expressionId: "x", target: "turn on", meaning: starterEntry("turn on")!.definition });
    expect(spares).toHaveLength(3);
    for (const spare of spares) {
      expect(starterEntry(spare)!.morphology, spare).toMatch(/verb/);
      expect(meaningsOverlap(starterEntry(spare)!.definition, starterEntry("turn on")!.definition), spare).toBe(false);
    }
  });
});

describe("the frame of a gap", () => {
  it.each([
    "As soon as they arrived at the campsite, the hikers ___ the lantern.",
    "Before the meeting started, Maria ___ her webcam.",
  ])("needs another form of the verb: %s", (sentence) => expect(gapNeedsVerbEnding(sentence)).toBe(true));
  it.each([
    "When we arrived, she asked me to ___ the lamp.",
    "After the lights went out, we could not ___ the radio.",
    "Before it gets dark, please ___ the lamp.",
  ])("takes the verb as it is: %s", (sentence) => expect(gapNeedsVerbEnding(sentence)).toBe(false));

  it("is one gap for an expression of several words", () => {
    const wrongOptions = ["look out for", "get away from", "come up with"];
    expect(read([{ sentence: "Buy some coffee today, or the office will ___ ___ ___ it by noon.", wrongOptions, hint: "" }],
      "run out of", "use all of something", 3).accepted[0].sentence).toBe("Buy some coffee today, or the office will ___ it by noon.");
  });
});

describe("a hint", () => {
  const data: PracticeHintData = {
    expression: "wake up", answer: "wake up", acceptedAnswers: ["wake up"], meaning: "stop sleeping", question: "stop sleeping",
    sentence: "I usually ___ before my alarm.", origin: null, morphology: null, collocations: ["woke up late", "wake up early"],
    confusables: [], translation: null, gapExample: "The baby woke up twice last night.",
  };

  it("hides an irregular form and never shows one", () => {
    const steps = buildPracticeHintSteps(data);
    expect(steps).toContain("Common phrases: \u2026 late; \u2026 early");
    expect(steps.join(" ")).not.toMatch(/woke|wake/);
    expect(practiceHintLeaks("She woke up in the dark.", data)).toBe(true);
  });
});
