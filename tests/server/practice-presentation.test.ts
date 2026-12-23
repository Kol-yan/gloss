import { describe, expect, it } from "vitest";
import { starterSet } from "@/server/learning/starter";
import { outputTaskPresentation } from "@/server/practice/sessions";

describe("own-answer task presentation", () => {
  it("asks a short question without the heading word when there is no context", () => {
    expect(outputTaskPresentation("define_in_own_words", "zzz unknown", "nothing")).toEqual({
      sentence: "", markedExpression: null, prompt: "What does it mean? Use your own words.",
    });
    expect(outputTaskPresentation("use_in_sentence", "zzz unknown", "nothing").prompt)
      .toBe("Write one sentence with this expression.");
  });

  it("shows a curated context sentence with the phrase marked", () => {
    const shown = [...starterSet().byText.values()]
      .map((entry) => outputTaskPresentation("define_in_own_words", entry.text, entry.definition))
      .find((presentation) => presentation.markedExpression);
    const range = shown!.markedExpression!;
    const phrase = shown!.sentence.slice(range.start, range.end);
    expect(shown!.prompt).toBe(`What does \u201C${phrase}\u201D mean in this sentence?`);
  });
});
