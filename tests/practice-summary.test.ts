import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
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
    expect(html).toContain("same as before");
    expect(html).not.toContain("No schedule change");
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

  it("says for each word how it went and when it comes back", () => {
    const html = render([
      { word: "resolve", beforeStatus: "learning", status: "ready", comesBackText: "in 3 days", checked: true, outcome: "correct", note: "Correct" },
      { word: "bring up", beforeStatus: "learning", status: "learning", comesBackText: "later today", checked: true, outcome: "missed", note: "Missed" },
      { word: "carry out", beforeStatus: "learning", status: "learning", comesBackText: "Comes back next round", checked: false, outcome: "skipped", note: "Skipped" },
    ]);
    expect(html).toContain("Correct · Learning → Ready to use");
    expect(html).toContain("back in 3 days");
    expect(html).toContain("Missed · Learning");
    expect(html).toContain("back later today");
    // A skip moved nothing: only its note, never a status line or "Not checked".
    expect(html).toContain(">Skipped<");
    expect(html).toContain("Comes back next round");
    expect(html).not.toContain("Not checked");
  });

  it("lets the list reach the card edge and keeps the return text on one line", () => {
    const css = readFileSync(path.join(process.cwd(), "src/components/practice-summary.css"), "utf8");
    const block = css.match(/\.practice-summary \{[^}]*\}/)?.[0] ?? "";
    expect(block).toMatch(/width:\s*100%/);
    expect(block).not.toMatch(/max-width/);
    const ret = (css.match(/^\.practice-summary-return \{[^}]*\}/gm) ?? []).join("");
    expect(ret).toMatch(/white-space:\s*nowrap/);
    expect(css).toMatch(/grid-template-columns:[^;]*max-content;/);
  });

  it("renders nothing without words", () => {
    expect(render(undefined)).toBe("");
    expect(render([])).toBe("");
    expect(render(words)).toContain("practice-summary-list");
  });

  it("never clips or scrolls the list: every row of the round stays on the page", () => {
    const css = readFileSync(path.join(process.cwd(), "src/components/practice-summary.css"), "utf8");
    expect(css).not.toMatch(/max-height/);
    expect(css).not.toMatch(/overflow(-y)?\s*:\s*(auto|scroll)/);
  });

  it("renders one aligned row of word, move and return time for every word of a long round", () => {
    const long: NonNullable<PracticeSessionFinishResponse["words"]> = Array.from({ length: 12 }, (_, index) => ({
      word: `word ${index % 11}`,
      beforeStatus: "learning" as const,
      status: "ready" as const,
      comesBackText: "tomorrow",
      checked: true,
    }));
    const html = render(long);
    expect(html.match(/<li /g)).toHaveLength(12);
    for (const item of html.split("<li ").slice(1)) {
      expect(item).toContain("practice-summary-word");
      expect(item).toContain("practice-summary-state");
      expect(item).toContain("practice-summary-return");
    }
  });

  it("gives a word asked twice two separate rows without a duplicate key warning", () => {
    const errors: unknown[][] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args); });
    try {
      const html = render([
        { word: "adapt", beforeStatus: "learning", status: "ready", comesBackText: "tomorrow", checked: true },
        { word: "adapt", beforeStatus: "ready", status: "ready", comesBackText: "in 4 days", checked: true },
      ]);
      expect(html.match(/practice-summary-word">adapt</g)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
    expect(errors.filter((args) => String(args[0]).includes("same key") || String(args[0]).includes("unique"))).toEqual([]);
  });
});
