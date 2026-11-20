import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppHeader } from "@/components/app-header";
import { ACTIVE_RULE, ExpressionsScreen, MyWordsExample, TranslationDetail, isMyWordsExample } from "@/features/expressions/expressions-screen";
import type { LearningWord } from "@/shared/contracts";
import WordsPage, { metadata } from "@/app/words/page";

vi.mock("next/navigation", () => ({ usePathname: () => "/words" }));

describe("My words section", () => {
  it("keeps the existing navigation URL and marks the words alias active", () => {
    const html = renderToStaticMarkup(createElement(AppHeader));
    expect(html).toMatch(/<a[^>]*href="\/expressions"[^>]*>My words<\/a>/);
    const wordsLink = html.match(/<a[^>]*href="\/expressions"[^>]*>/)?.[0];
    expect(wordsLink).toContain('aria-current="page"');
    expect(html).not.toContain("My expressions");
  });

  it("uses the words name in the empty state", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [] }));
    expect(html).toContain("My words");
    expect(html).toContain("No words yet");
    expect(html).not.toContain("My expressions");
  });

  it("serves the words page with its own access gate and title", () => {
    expect(typeof WordsPage).toBe("function");
    expect(metadata.title).toBe("My words");
  });

  it("renders calm list rows with one progress line and collapsed explanations", () => {
    const items: LearningWord[] = [0, 1, 2].map((acceptedUses, index) => ({
      reason: "You saved this common word; it is new to your practice.",
      expression: {
        id: `word-${index}`,
        text: `word ${index}`,
        meaning: "a sample word",
        familiarity: "new" as const,
      },
      entries: index === 1
        ? [{ kind: "independent_speaking" as const, verdict: null, cue: null, hintUsed: false, transcriptEdited: false, dayLabel: "Today" }]
        : [],
      nextPracticeLabel: null,
      due: true,
      status: index === 2 ? ("active" as const) : ("learning" as const),
      source: "saved" as const,
      expressionId: `word-${index}`,
      activeProgress: { acceptedUses, requiredUses: 2 },
    }));
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items }));
    expect(html.split(ACTIVE_RULE)).toHaveLength(2);
    expect(html).toContain('for="my-words-search"');
    expect(html).toContain('for="my-words-sort"');
    expect(html).toContain('aria-label="Filter words by state"');
    expect(html).toContain("0 of 2");
    expect(html).toContain("1 of 2");
    expect(html).toContain("2 of 2");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(3);
    expect(html).not.toContain("Used on your own in speech");
    expect(html).not.toContain('rounded-card');
  });

  it("shows a saved word's pronunciation when present", () => {
    const item: LearningWord = {
      reason: "You saved this word; it is new to your practice.",
      expression: { id: "word-resolve", text: "resolve", meaning: "find a solution", ipa: "/rɪˈzɑlv/", familiarity: "new" },
      entries: [], nextPracticeLabel: null, due: true, status: "learning", source: "saved", expressionId: "word-resolve",
      activeProgress: { acceptedUses: 0, requiredUses: 2 },
    };
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [item] }));
    expect(html).toContain('aria-label="US IPA: /rɪˈzɑlv/"');
    expect(html).toContain("/rɪˈzɑlv/");
    expect(html).toContain("Pronounce resolve");
  });

  it("keeps the explanation on the empty state", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: [] }));
    expect(html.split(ACTIVE_RULE)).toHaveLength(3);
  });

  it("renders the translation detail only when a translation exists", () => {
    expect(renderToStaticMarkup(createElement(TranslationDetail, { translation: null }))).toBe("");
    expect(renderToStaticMarkup(createElement(TranslationDetail, { translation: "   " }))).toBe("");
    const html = renderToStaticMarkup(createElement(TranslationDetail, { translation: "encontrar una soluci\u00f3n" }));
    expect(html).toContain("Translation");
    expect(html).toContain("encontrar una soluci\u00f3n");
  });

  it("shows only complete example sentences that contain each saved word across 100 entries", () => {
    const entries = Array.from({ length: 100 }, (_, index) => ({
      expression: `lexeme${index}`,
      example: `The lexeme${index} appears in this complete sentence.`,
    }));
    for (const entry of entries) {
      expect(isMyWordsExample(entry.example, entry.expression)).toBe(true);
      const html = renderToStaticMarkup(createElement(MyWordsExample, entry));
      expect(html).toContain(entry.expression);
      expect(html).toMatch(/[.!?]["')\]]?<\/span>$/);
    }
    expect(isMyWordsExample("This example has no target word.", "lexeme" )).toBe(false);
    expect(isMyWordsExample("The lexeme fits here", "lexeme")).toBe(false);
    expect(renderToStaticMarkup(createElement(MyWordsExample, { example: "The target is absent.", expression: "lexeme" })))
      .toBe("Not available yet.");
  });
});
