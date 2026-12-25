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
  it("shows each word and nothing about when it returns or status moves", () => {
    const html = render(words);
    expect(html).toContain("bottleneck");
    expect(html).not.toContain("tomorrow");
    expect(html).not.toContain("same as before");
    expect(html).not.toContain("No schedule change");
    expect(html).not.toContain("→");
    expect(html).not.toContain("My words");
  });

  it("marks each row with the verdict of its answer", () => {
    const html = render([
      { word: "resolve", beforeStatus: "learning", status: "ready", comesBackText: "in 3 days", checked: true, outcome: "correct" },
      { word: "bring up", beforeStatus: "learning", status: "learning", comesBackText: "later today", checked: true, outcome: "missed" },
      { word: "go on", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "almost" },
      { word: "carry out", beforeStatus: "learning", status: "learning", comesBackText: "Comes back next round", checked: false, outcome: "skipped", note: "Skipped" },
    ]);
    for (const label of ["Correct", "Not quite", "Almost", "Not counted"]) expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(">Skipped<");
  });

  it("opens a row to the meaning and the example with the word marked", () => {
    const html = render([
      { word: "go off", beforeStatus: "learning", status: "learning", comesBackText: "tomorrow", checked: true, outcome: "correct", meaning: "start ringing", example: "The alarm went off." },
    ]);
    expect(html).toContain("<details>");
    expect(html).toContain("start ringing");
    expect(html).toContain("<strong>went off</strong>");
  });

  it("renders a row without details when nothing was stored", () => {
    expect(render(words)).not.toContain("<details>");
  });

  it("renders nothing without words", () => {
    expect(render(undefined)).toBe("");
    expect(render([])).toBe("");
  });

  it("never clips or scrolls the list: every row of the round stays on the page", () => {
    const css = readFileSync(path.join(process.cwd(), "src/components/practice-summary.css"), "utf8");
    expect(css).not.toMatch(/max-height/);
    expect(css).not.toMatch(/overflow(-y)?\s*:\s*(auto|scroll)/);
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
