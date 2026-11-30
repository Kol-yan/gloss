import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PracticeSummary } from "@/components/practice-summary";
import type { PracticeSessionFinishResponse } from "@/shared/contracts";

const words: NonNullable<PracticeSessionFinishResponse["words"]> = [
  { word: "bottleneck", beforeStatus: "learning", status: "ready", comesBackText: "tomorrow", checked: true },
  { word: "resolve", beforeStatus: "ready", status: "ready", comesBackText: "in 2 days", checked: true },
  { word: "carry out", beforeStatus: "learning", status: "learning", comesBackText: "No schedule change", checked: false },
];

function render(value: PracticeSessionFinishResponse["words"]): string {
  return renderToStaticMarkup(createElement(PracticeSummary, { words: value }));
}

describe("practice summary", () => {
  it("lists words with a transition only when the status moved", () => {
    const html = render(words);
    expect(html).toContain("bottleneck");
    expect(html).toContain("Learning → Ready to use");
    expect(html).toContain("resolve");
    expect(html).not.toContain("Ready to use → Ready to use");
  });

  it("shows the return text, the writing note and the My words link", () => {
    const html = render(words);
    expect(html).toContain("tomorrow");
    expect(html).toContain("No schedule change");
    expect(html).toContain("Use these words in your writing to make them active.");
    expect(html).toContain("My words");
    expect(html).toContain('href="/words"');
  });

  it("marks unchecked words as not checked and never shows movement for them", () => {
    const html = render([
      { word: "carry out", beforeStatus: "learning", status: "ready", comesBackText: "tomorrow", checked: false },
    ]);
    expect(html).toContain("carry out");
    expect(html).toContain("Not checked");
    expect(html).not.toContain("→");
  });

  it("renders nothing without words and keeps the list scrollable", () => {
    expect(render(undefined)).toBe("");
    expect(render([])).toBe("");
    const html = render(words);
    expect(html).toContain("practice-summary-list");
  });
});
