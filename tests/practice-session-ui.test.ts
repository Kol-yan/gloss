import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PracticeSession } from "@/components/practice-session";
import {
  createFixturePracticeClient,
  practiceFixtureExercises,
  practiceFixtureHintSteps,
  type PracticeFixtureName,
} from "@/lib/practice-session-fixtures";

afterEach(() => vi.unstubAllGlobals());

function renderFixture(name: PracticeFixtureName): string {
  return renderToStaticMarkup(createElement(PracticeSession, {
    client: createFixturePracticeClient(name),
    initialFixture: name,
  }));
}

describe("practice session UI", () => {
  it("gives every task type its own caption and clear instruction", () => {
    const cases = [
      ["cloze", "Complete the sentence", "Choose the expression that completes the sentence."],
      ["meaning-recognition", "Meaning in context", "Choose the meaning of the highlighted expression."],
      ["definition-match", "Match the definition", "Choose the expression that matches the meaning."],
      ["collocation-fill", "Complete the phrase", "Complete the phrase with the expression that fits."],
      ["meaning-to-word", "Recall the expression", "Write the expression that matches the meaning."],
      ["define-in-own-words", "Explain the expression", "Explain “bottleneck” in your own words."],
      ["use-in-sentence", "Use the expression", "Write a sentence using “bottleneck”."],
    ] as const;

    for (const [fixture, caption, instruction] of cases) {
      const html = renderFixture(fixture);
      expect(html).toContain(caption);
      expect(html).toContain(instruction);
      expect(html).toContain('role="progressbar"');
    }
    expect(renderFixture("meaning-to-word")).toContain("Enter checks");
    const meaningToWord = renderFixture("meaning-to-word");
    expect(meaningToWord).toContain("The weather changed before the hike, so we packed different clothes.");
    expect(meaningToWord).toContain("Change your approach to fit new information.");
    expect(meaningToWord).not.toContain(">adapt</p>");
    expect(renderFixture("define-in-own-words")).toContain("Ctrl+Enter or Cmd+Enter checks");
  });

  it("marks the exact highlighted expression and displays all three accumulated hints", () => {
    const highlighted = renderFixture("meaning-recognition");
    expect(highlighted).toContain("<mark>bottleneck</mark>");

    const labels = ["Origin &amp; structure", "Used in phrases", "Meaning"];
    for (const [index, fixture] of (["hint-1", "hint-2", "hint-3"] as const).entries()) {
      const html = renderFixture(fixture);
      for (const label of labels.slice(0, index + 1)) expect(html).toContain(label);
      expect(html).toContain(index === 0 ? ">Another hint</button>" : ">Last hint</button>");
      expect(html).toContain("Hints shown");
    }
    const thirdHint = practiceFixtureHintSteps[2].toLocaleLowerCase();
    const cloze = practiceFixtureExercises[2];
    expect(thirdHint).not.toContain(cloze.answer.toLocaleLowerCase());
    expect(thirdHint).not.toContain(cloze.word.toLocaleLowerCase());
    expect((cloze.options ?? []).some((option) => thirdHint.includes(option.toLocaleLowerCase()))).toBe(false);
  });

  it("keeps a labeled exit link in every active practice state", () => {
    for (const fixture of ["cloze", "correct", "familiarity"] as const) {
      const html = renderFixture(fixture);
      expect(html).toContain('aria-label="Practice session actions"');
      expect(html).toMatch(/<a[^>]+href="\/"[^>]*>Exit practice<\/a>/);
    }
  });

  it("shows a calm Correct card once, without duplicated result history", () => {
    const html = renderFixture("correct");
    expect(html.match(/>Correct</g) ?? []).toHaveLength(1);
    expect(html).toContain("adapt");
    expect(html).toContain("Common frequency");
    expect(html).toContain("US IPA");
    expect(html).toContain("Pronounce adapt");
    expect(html).toContain("Meaning");
    expect(html).toContain("Translation: Change to fit a new situation");
    expect(html).toContain("Example");
    expect(html).toContain("We’ll bring it back in 2 days.");
    expect(html).not.toMatch(/20\d\d-\d\d-\d\d/);
    expect(html).not.toContain("This session · correct");
  });

  it("uses neutral Review copy and calls out a new word", () => {
    const review = renderFixture("review");
    const newWord = renderFixture("new-word");
    expect(review).toContain(">Review</p>");
    expect(review).not.toContain("We’ll bring this back sooner");
    expect(newWord).toContain("New word");
  });

  it("uses text labels for reactions and renders the expanded reaction list", () => {
    const html = renderFixture("reactions-open");
    for (const label of ["I already know this", "Too easy", "Not relevant", "Too hard", "Like topic"]) {
      expect(html).toContain(label);
    }
    const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
    for (const [, attributes, body] of buttons) {
      const text = body.replace(/<[^>]+>/g, "").trim();
      expect(text || attributes).toBeTruthy();
    }
  });

  it("shows model feedback, its checklist and the disagreement action", () => {
    const html = renderFixture("model-feedback");
    expect(html).toContain("Model feedback");
    expect(html).toContain("Your explanation captures the main idea.");
    expect(html).toContain("Explains that progress is slowed");
    expect(html).toContain("I disagree");
  });

  it("asks familiarity with four labeled choices", () => {
    const html = renderFixture("familiarity");
    expect(html).toContain("How familiar was this expression before today?");
    for (const label of ["New to me", "Seen it before", "I know it, but don’t use it", "I use it"]) {
      expect(html).toContain(label);
    }
  });

  it("renders loading and end states from local fixtures", () => {
    const loading = renderFixture("loading");
    const end = renderFixture("end");
    expect(loading).toContain("Opening your next exercise.");
    expect(loading).toContain('role="status"');
    expect(end).toContain("6 of 8 answers correct");
    expect(end).toContain("You spent 6 minutes in this round.");
    expect(end).toContain("Back to writing");
    expect(end).toContain("Start another round");
    expect(end).toContain("Set up your tools");
    expect(end).not.toContain("See my words");
  });

  it("keeps all fixture states local without calling fetch", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const names: PracticeFixtureName[] = [
      "preparing", "recognise", "meaning", "gap", "recall", "correct", "wrong", "end", "end-wait", "waiting", "error",
      "cloze", "meaning-recognition", "definition-match", "collocation-fill", "meaning-to-word", "define-in-own-words", "use-in-sentence",
      "hint-1", "hint-2", "hint-3", "review", "new-word", "reactions-open", "familiarity", "model-feedback", "loading",
      "resume-hints",
    ];
    for (const name of names) expect(renderFixture(name)).not.toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps deterministic exercise fixtures aligned with their task contracts", () => {
    expect(practiceFixtureExercises.map(({ taskType }) => taskType)).toEqual([
      "meaning_recognition", "definition_match", "cloze", "meaning_to_word",
      "collocation_fill", "define_in_own_words", "use_in_sentence", "meaning_recognition",
    ]);
    for (const exercise of practiceFixtureExercises) {
      if (exercise.taskType === "meaning_recognition") expect(exercise.markedExpression).not.toBeNull();
    }
  });
});
