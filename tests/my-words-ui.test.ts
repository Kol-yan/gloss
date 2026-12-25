import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AppHeader } from "@/components/app-header";
import { ACTIVE_RULE, ExpressionsScreen, MY_WORDS_HELP_LABEL, frequencyLabel, MyWordsExample, TranslationDetail, isMyWordsExample, WordRowDetails, wordMoves } from "@/features/expressions/expressions-screen";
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
    // The rule waits behind the "?" next to the heading.
    expect(html).not.toContain(ACTIVE_RULE);
    expect(html).not.toContain("Words you save and practice stay together here.");
    expect(html).toContain(`aria-label="${MY_WORDS_HELP_LABEL}"`);
    expect(html).toContain('for="my-words-search"');
    expect(html).toContain('for="my-words-sort"');
    expect(html).toContain('aria-label="Filter words by state"');
    // The meaning stands in the row; only a started word has a progress line.
    expect(html.match(/a sample word/g)).toHaveLength(3);
    expect(html).not.toContain("0 of 2");
    expect(html.match(/role="progressbar"/g)).toHaveLength(2);
    expect(html).toContain("1 of 2");
    expect(html).toContain("2 of 2");
    expect(html.match(/aria-controls="word-details-/g)).toHaveLength(3);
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
    expect(html.split(ACTIVE_RULE)).toHaveLength(2);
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
      .toBe("");
  });

  const base: LearningWord = {
    reason: "You saved this word; it is new to your practice.",
    expression: { id: "word-resolve", text: "resolve", meaning: "find a solution", familiarity: "new" },
    entries: [], nextPracticeLabel: null, due: false, status: "learning", source: "saved", expressionId: "word-resolve",
    activeProgress: { acceptedUses: 0, requiredUses: 2 },
  };
  const renderRow = (item: LearningWord) => renderToStaticMarkup(createElement(ExpressionsScreen, { items: [item] }));
  const renderDetails = (item: LearningWord) =>
    renderToStaticMarkup(createElement(WordRowDetails, { item, id: "details" }));

  it("puts the reason sign right after the word, visible without expanding the row", () => {
    const html = renderRow(base);
    expect(html.match(/aria-label="Why this word now\?"/g)).toHaveLength(1);
    const wordAt = html.indexOf(">resolve</span></button>");
    const signAt = html.indexOf('aria-label="Why this word now?"');
    expect(wordAt).toBeGreaterThan(0);
    expect(signAt).toBeGreaterThan(wordAt);
    // Nothing sits between the word and its sign: not the state, not a label.
    const between = html.slice(wordAt, signAt);
    expect(between).not.toContain("Learning");
    expect(between).not.toContain("Details");
    expect(between).not.toMatch(/<h3/);
  });

  it("labels only the uncommon and rare words, never the common ones", () => {
    const common = renderRow({ ...base, frequency: "common" });
    expect(common).not.toContain("Common");
    expect(common).not.toContain("Uncommon");
    expect(common).not.toContain("Rare");
    expect(renderRow(base)).not.toContain("Uncommon");
    expect(renderRow({ ...base, frequency: "uncommon" })).toContain(">Uncommon<");
    const rare = renderRow({ ...base, frequency: "rare" });
    expect(rare).toContain(">Rare<");
    expect(rare).not.toMatch(/zipf/i);
    expect(frequencyLabel("common")).toBeNull();
    expect(frequencyLabel(undefined)).toBeNull();
  });

  it("keeps the state and frequency readable by a screen reader through the word button", () => {
    const html = renderRow({ ...base, frequency: "uncommon" });
    const nameButton = html.match(/<button[^>]*aria-controls="word-details-0"[^>]*>/)?.[0] ?? "";
    const describedBy = nameButton.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeTruthy();
    const meta = html.slice(html.indexOf(`id="${describedBy}"`));
    // Only the decorative "Details" cue is hidden from assistive technology.
    const hiddenAt = meta.indexOf("aria-hidden");
    expect(hiddenAt).toBeGreaterThan(0);
    const metaBlock = meta.slice(0, hiddenAt);
    expect(metaBlock).toContain("Learning");
    expect(metaBlock).toContain("Uncommon");
    expect(meta.slice(hiddenAt, meta.indexOf("</div>"))).toContain("Details");
    expect(html).not.toMatch(/<button[^>]*aria-hidden="true"/);
  });

  it("shows no empty fields: a block without content is left out", () => {
    const empty = renderDetails({ ...base, expression: { ...base.expression, meaning: "  " }, example: null, translation: null });
    expect(empty).not.toContain("Definition");
    expect(empty).not.toContain("Example");
    expect(empty).not.toContain("Not available yet.");
    const unusable = renderDetails({ ...base, example: "The target is absent." });
    expect(unusable).not.toContain("Example");
    const full = renderDetails({ ...base, example: "We will resolve the issue today." });
    expect(full).toContain("Definition");
    expect(full).toContain("find a solution");
    expect(full).toContain("Example");
    expect(full).toContain("We will resolve the issue today.");
  });

  it("shows the move buttons in the opened row and no second reason sign there", () => {
    const html = renderDetails(base);
    expect(html).toContain("Mark as known");
    expect(html).toContain(">Hide<");
    expect(html).not.toContain("Move back to learning");
    expect(html).not.toContain("Why this word now?");
    expect(renderDetails({ ...base, status: "active" })).not.toContain(">Hide<");
  });

  it("offers the row moves that make sense for each state, never for an active word", () => {
    expect(wordMoves("learning").map((move) => move.label)).toEqual(["Mark as known", "Hide"]);
    expect(wordMoves("ready").map((move) => move.label)).toEqual(["Move back to learning", "Hide"]);
    expect(wordMoves("hidden").map((move) => move.label)).toEqual(["Move back to learning"]);
    expect(wordMoves("active")).toEqual([]);
  });
});
