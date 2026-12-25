import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExpressionsScreen } from "@/features/expressions/expressions-screen";
import { GrammarPoints, NOT_FOR_ME_HELP } from "@/features/expressions/grammar-points";
import { SAMPLE_HISTORY } from "@/features/expressions/fixtures";
import type { GrammarPoint } from "@/shared/contracts";

const POINTS: GrammarPoint[] = [
  { id: "g1", title: "will call → call", ruleLine: "Use the present: unless you call.", status: "learning", correct: 1, required: 2 },
  { id: "g2", title: "a → an", ruleLine: "An before a vowel sound.", status: "learning", correct: 0, required: 2 },
];

describe("Grammar next to Words", () => {
  it("shows both tabs and keeps the words page unchanged under Words", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: SAMPLE_HISTORY, onTabChange: () => undefined }));
    expect(html).toContain('role="tablist"');
    expect(html).toContain(">Words<");
    expect(html).toContain(">Grammar<");
    expect(html).toContain("Search words");
  });

  it("without a way to switch the page looks as before", () => {
    const html = renderToStaticMarkup(createElement(ExpressionsScreen, { items: SAMPLE_HISTORY }));
    expect(html).not.toContain('role="tablist"');
    expect(html).toContain("Search words");
  });

  it("lists each point like a word: name, state, rule line, progress", () => {
    const html = renderToStaticMarkup(createElement(GrammarPoints, { points: POINTS }));
    expect(html).toContain("will call → call");
    expect(html).toContain("Use the present: unless you call.");
    expect(html).toContain("Learning");
    expect(html).toContain("Correct on your own: <span class=\"font-semibold text-ink\">1 of 2</span>");
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain("Not for me");
    expect(html).not.toContain(NOT_FOR_ME_HELP);
  });

  it("draws one line under the tabs and starts where Words starts", () => {
    const panel = (tab: "words" | "grammar", points: GrammarPoint[]) => renderToStaticMarkup(createElement(ExpressionsScreen, {
      items: SAMPLE_HISTORY, tab, onTabChange: () => undefined, grammarPoints: points,
    })).match(/<div id="my-words-panel"[^>]*>(<[^>]+>)/)!;
    expect(panel("grammar", POINTS)[1]).not.toMatch(/\bborder-(y|t)\b|\bmt-/);
    expect(panel("grammar", [])[1]).not.toMatch(/\bborder-(y|t)\b|\bmt-/);
    const margin = (html: string) => html.match(/<div[^>]*class="([^"]*)"/)![1];
    expect(margin(panel("grammar", POINTS)[0])).toBe(margin(panel("words", POINTS)[0]));
  });

  it("hides the words controls on the Grammar tab and says what an empty list means", () => {
    const grammar = renderToStaticMarkup(createElement(ExpressionsScreen, {
      items: SAMPLE_HISTORY, tab: "grammar", onTabChange: () => undefined, grammarPoints: [],
    }));
    expect(grammar).not.toContain("Search words");
    expect(grammar).not.toContain("Next up");
    expect(grammar).toContain("No grammar points yet");
    expect(grammar).toContain("three times in two weeks");
  });
});
