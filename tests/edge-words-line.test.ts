import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EDGE_LINE_HELP, EDGE_LINE_LABEL, EdgeWordsLine, edgeChipText } from "@/features/editor/edge-words-line";
import type { EdgeWord } from "@/shared/contracts";

const WORDS: EdgeWord[] = [
  { id: "w1", text: "reluctant", reason: "r", usedToday: false, acceptedUses: 1, requiredUses: 2 },
  { id: "w2", text: "meticulous", reason: "r", usedToday: false, acceptedUses: 0, requiredUses: 2 },
];

function render(text: string, words = WORDS, assisted: { start: number; end: number }[] = []) {
  return renderToStaticMarkup(createElement(EdgeWordsLine, { words, text, assisted }));
}

describe("the edge words line", () => {
  it("is one quiet line with each word and its progress", () => {
    const html = render("Nothing here yet.");
    expect(html).toContain(EDGE_LINE_LABEL);
    expect(html).toContain("reluctant 1 of 2");
    expect(html).toContain(">meticulous<");
    expect(html).not.toContain("✓");
  });

  it("keeps the explanation behind the question mark", () => {
    const html = render("");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(EDGE_LINE_HELP);
  });

  it("ticks a word the person wrote themselves, and not one a suggestion supplied", () => {
    const text = "The team was reluctant to start.";
    expect(render(text)).toContain("reluctant ✓ 1 of 2");
    const start = text.indexOf("reluctant");
    expect(render(text, WORDS, [{ start, end: start + 9 }])).not.toContain("✓");
  });

  it("ticks a word already used today", () => {
    expect(edgeChipText({ ...WORDS[1], usedToday: true }, false)).toBe("meticulous ✓");
  });

  it("draws nothing when there is no word", () => {
    expect(render("text", [])).toBe("");
  });
});
