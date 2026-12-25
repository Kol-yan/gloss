import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExpressionsScreen } from "@/features/expressions/expressions-screen";
import { NEXT_UP_EXPLANATION, NEXT_UP_HELP_LABEL, NextUp, newTodayText, practiceWordsHref } from "@/features/expressions/next-up";
import type { LearningWord, NextUpList } from "@/shared/contracts";

const LIST: NextUpList = {
  newLeft: 3,
  words: [
    { id: "w1", text: "reluctant", ipa: "rɪˈlʌktənt", label: "not_used_yet", meaning: "Not willing to do something.", reason: "You understand it. Time to use it.", activeProgress: { acceptedUses: 0, requiredUses: 2 } },
    { id: "w2", text: "meticulous", ipa: null, label: "your_writing", meaning: null, reason: "Close to what you wrote this week.", activeProgress: { acceptedUses: 1, requiredUses: 2 } },
    { id: "w3", text: "bottleneck", ipa: null, label: "common", reason: "Very common, so it pays to know it.", activeProgress: { acceptedUses: 0, requiredUses: 2 } },
  ],
};

function item(id: string, text: string): LearningWord {
  return {
    expression: { id, text, meaning: "m", familiarity: "new" },
    reason: "You saved this word to learn.",
    entries: [],
    nextPracticeLabel: null,
    due: true,
    status: "learning",
    source: "saved",
    expressionId: id,
    activeProgress: { acceptedUses: 0, requiredUses: 2 },
  };
}

describe("Next up section", () => {
  it("shows the meaning and one reason per word, and a progress line only for a started word", () => {
    const html = renderToStaticMarkup(createElement(NextUp, { nextUp: LIST, totalWords: 24, listId: "my-words-list" }));
    expect(html).toContain("Next up");
    for (const word of LIST.words) {
      expect(html).toContain(word.text);
      expect(html).toContain(word.reason);
    }
    expect(html).toContain("Not willing to do something.");
    // The reason line says it already, so there is no second label.
    for (const label of ["Not used yet", "Your writing", ">Common<"]) expect(html).not.toContain(label);
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="meticulous progress to active use"');
    expect(html).not.toContain("0 of 2");
    expect(html).toContain("3 new today");
    expect(html).toContain("All words (24)");
    expect(html).toContain('href="#my-words-list"');
  });

  it("leads to a round of exactly the listed words", () => {
    const html = renderToStaticMarkup(createElement(NextUp, { nextUp: LIST, totalWords: 24, listId: "x" }));
    expect(practiceWordsHref(["w1", "w2", "w3"])).toBe("/practice?expressions=w1,w2,w3");
    expect(html).toMatch(/<a[^>]*href="\/practice\?expressions=w1,w2,w3"[^>]*>Practice these words<\/a>/);
    const one = renderToStaticMarkup(createElement(NextUp, { nextUp: { ...LIST, words: LIST.words.slice(0, 1) }, totalWords: 1, listId: "x" }));
    expect(one).toContain(">Practice this word</a>");
  });

  it("keeps the four-signal explanation behind the question mark", () => {
    const html = renderToStaticMarkup(createElement(NextUp, { nextUp: LIST, totalWords: 3, listId: "x" }));
    expect(html).toContain(`aria-label="${NEXT_UP_HELP_LABEL}"`);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(NEXT_UP_EXPLANATION);
    expect(NEXT_UP_EXPLANATION).toMatch(/how common.*fits what you write and say.*progress.*understand it but do not use it yet/);
  });

  it("says nothing about new words when none is left, and says how many are left otherwise", () => {
    expect(newTodayText(0)).toBeNull();
    expect(newTodayText(3)).toBe("3 new today");
    expect(newTodayText(1)).toBe("1 new left today");
  });

  it("renders nothing for an empty list", () => {
    expect(renderToStaticMarkup(createElement(NextUp, { nextUp: { words: [], newLeft: 3 }, totalWords: 0, listId: "x" }))).toBe("");
  });

  it("sits above the full list on My words, and is left out while searching or filtering", () => {
    const items = [item("w1", "reluctant")];
    const plain = renderToStaticMarkup(createElement(ExpressionsScreen, { items, nextUp: LIST }));
    expect(plain).toContain('aria-label="Next up"');
    expect(plain.indexOf('aria-label="Next up"')).toBeLessThan(plain.indexOf('aria-label="Your words"'));
    expect(plain).toContain('id="my-words-list"');
    const searched = renderToStaticMarkup(createElement(ExpressionsScreen, { items, nextUp: LIST, search: "rel" }));
    expect(searched).not.toContain('aria-label="Next up"');
    const filtered = renderToStaticMarkup(createElement(ExpressionsScreen, { items, nextUp: LIST, status: "ready" }));
    expect(filtered).not.toContain('aria-label="Next up"');
    const without = renderToStaticMarkup(createElement(ExpressionsScreen, { items }));
    expect(without).not.toContain('aria-label="Next up"');
  });

  it("shows the transcription of an expression in Next up and in My words", () => {
    const phrase: NextUpList = {
      newLeft: 1,
      words: [{ id: "p1", text: "bring in", ipa: "/br\u026a\u014b \u026an/", label: "common", reason: "Very common, so it pays to know it.", activeProgress: { acceptedUses: 0, requiredUses: 2 } }],
    };
    const html = renderToStaticMarkup(createElement(NextUp, { nextUp: phrase, totalWords: 1, listId: "x" }));
    expect(html).toContain("US IPA: /br\u026a\u014b \u026an/");
    expect(html).toContain("Pronounce bring in");
    const row = item("p1", "bring in");
    row.expression.ipa = "/br\u026a\u014b \u026an/";
    const list = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [row] }));
    expect(list).toContain("US IPA: /br\u026a\u014b \u026an/");
  });
});
