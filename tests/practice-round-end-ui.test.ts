import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PracticeSession } from "@/components/practice-session";
import { PracticeSummary, RoundAdvice } from "@/components/practice-summary";
import { WordRowDetails } from "@/features/expressions/expressions-screen";
import type { PracticeFixtureName } from "@/lib/practice-session-fixtures";
import type { LearningWord, PracticeSessionFinishWord } from "@/shared/contracts";

vi.mock("next/navigation", () => ({ usePathname: () => "/practice" }));

// Words that promise when something returns.
const RETURN_WORDS = /\bback\b|tomorrow|later today|next review|next practice|next round|in \d+ days|again soon|same as before|comes? back|review schedule|\bdue\b|will be ready/i;
const text = (html: string) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const fixture = (name: PracticeFixtureName) => renderToStaticMarkup(createElement(PracticeSession, { initialFixture: name }));

describe("no return dates in practice", () => {
  const row = (over: Partial<PracticeSessionFinishWord>): PracticeSessionFinishWord => ({
    word: "resolve", beforeStatus: "learning", status: "ready", comesBackText: "in 3 days", checked: true, outcome: "correct", ...over,
  });

  it("shows what the learner did or nothing at the right of a row", () => {
    const html = renderToStaticMarkup(createElement(PracticeSummary, { words: [
      row({}), row({ word: "go on", outcome: "hinted", note: "With a hint" }), row({ word: "carry out", outcome: "skipped", checked: false, note: "Skipped" }),
    ] }));
    expect(html.match(/practice-summary-note/g)).toHaveLength(2);
    expect(html).toContain(">With a hint<");
    expect(html).toContain(">Skipped<");
    expect(text(html)).not.toMatch(RETURN_WORDS);
  });

  it.each<PracticeFixtureName>(["end", "end-long", "end-wait", "end-mixed", "end-errors", "end-clean", "end-unchecked", "end-partly-unchecked",
    "end-empty", "correct", "wrong", "review", "unchecked-answer", "model-feedback", "hidden-word"])(
    "names no date or deadline on the %s screen", (name) => {
      expect(text(fixture(name))).not.toMatch(RETURN_WORDS);
    });

  it("says what to do now when no word is waiting", () => {
    const html = fixture("end-empty");
    expect(html).toContain("That is all for now");
    expect(html).toContain("You can still practice any word from your list.");
    expect(html).toMatch(/<a class="practice-session-primary-button[^"]*" href="\/expressions">Open My words/);
  });
});

describe("My words", () => {
  const item = (over: Partial<LearningWord>): LearningWord => ({
    reason: "You saved this word to learn.",
    expression: { id: "11111111-1111-4111-8111-111111111111", text: "resolve", meaning: "find a solution", familiarity: "new" },
    entries: [], nextPracticeLabel: "In 3 days", due: false, status: "learning", source: "saved",
    expressionId: "11111111-1111-4111-8111-111111111111", activeProgress: { acceptedUses: 0, requiredUses: 2 }, ...over,
  });
  const details = (over: Partial<LearningWord>) => renderToStaticMarkup(createElement(WordRowDetails, { item: item(over), id: "d" }));

  it("shows no return date", () => {
    expect(text(details({}))).not.toMatch(RETURN_WORDS);
  });

  it.each(["learning", "ready", "active"] as const)("offers practice for a %s word that is not due", (status) => {
    expect(details({ status })).toContain('href="/practice?expression=11111111-1111-4111-8111-111111111111"');
  });

  it("names the word in the link for a starter word too, and offers nothing for a hidden one", () => {
    expect(details({ expressionId: null, source: "starter" })).toContain('href="/practice?expression=11111111-1111-4111-8111-111111111111"');
    expect(details({ status: "hidden" })).not.toContain("Practice now");
  });
});

describe("the advice under the list", () => {
  const render = (kind: "easier_task" | "less_often") => renderToStaticMarkup(createElement(RoundAdvice, {
    advice: { kind, expressionId: "11111111-1111-4111-8111-111111111111", word: "take in" },
    disabled: false, onEasier: () => undefined, onLessOften: async () => true, onUndo: async () => true,
  }));

  it("names the word and one action", () => {
    expect(text(render("easier_task")).trim()).toBe("You missed take in three times in a row. Try an easier task");
    expect(text(render("less_often")).trim()).toBe("You got take in right three times in a row. Show it less often");
    expect(render("easier_task").match(/<button/g)).toHaveLength(1);
  });

  it("stands between the list and the buttons, and only when there is something to say", () => {
    const html = fixture("end-errors");
    expect(html.indexOf("practice-advice")).toBeGreaterThan(html.lastIndexOf("practice-summary-item"));
    expect(html.indexOf("practice-advice")).toBeLessThan(html.indexOf("Start another round"));
    expect(fixture("end-clean")).toContain("Show it less often");
    expect(fixture("end-mixed")).not.toContain("practice-advice");
  });
});
