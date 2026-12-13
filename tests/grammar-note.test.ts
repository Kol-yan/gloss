import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GRAMMAR_NOTE_HELP, GRAMMAR_NOTE_TEXT, GrammarNote } from "@/features/editor/grammar-note";
import { mistakeContext } from "@/features/editor/mistake-context";
import { SuggestionRail } from "@/features/editor/suggestion-rail";

const noop = () => undefined;

describe("the quiet line after the third repeat", () => {
  it("says it once, with Not for me, and keeps the help behind the question mark", () => {
    const html = renderToStaticMarkup(createElement(GrammarNote, { onNotForMe: noop }));
    expect(html).toContain(GRAMMAR_NOTE_TEXT);
    expect(GRAMMAR_NOTE_TEXT).toBe("Third time in two weeks. Added to practice.");
    expect(html).toContain("Not for me");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain(GRAMMAR_NOTE_HELP);
  });

  it("sits in the suggestion panel only when given", () => {
    const base = {
      suggestions: [], text: "Hi.", activeId: null, canUndo: true, notice: null, textIsEmpty: false, checkedClean: false,
      onActivate: noop, onDeactivate: noop, onFocusCard: noop, onApply: noop, onDismiss: noop, onUndo: noop,
    };
    expect(renderToStaticMarkup(createElement(SuggestionRail, base))).not.toContain("data-grammar-note");
    const html = renderToStaticMarkup(createElement(SuggestionRail, {
      ...base, grammarNote: createElement(GrammarNote, { onNotForMe: noop }),
    }));
    expect(html).toContain("data-grammar-note");
    expect(html).toContain(GRAMMAR_NOTE_TEXT);
  });
});

describe("the sentence kept with a mistake", () => {
  it("takes the sentence around the edit and points at it", () => {
    const text = "It was fine. Unless you will call me, I will leave. Bye.";
    const start = text.indexOf("will call");
    const found = mistakeContext(text, start, start + "will call".length);
    expect(found?.context).toBe("Unless you will call me, I will leave.");
    expect(found?.context.slice(found!.spanStart, found!.spanStart + 9)).toBe("will call");
  });

  it("works at the start and the end of the text", () => {
    const first = mistakeContext("I has a dog.", 2, 5);
    expect(first).toEqual({ context: "I has a dog.", spanStart: 2 });
    const last = mistakeContext("Hello there. She go home", 17, 19);
    expect(last?.context).toBe("She go home");
    expect(last?.context.slice(last!.spanStart, last!.spanStart + 2)).toBe("go");
  });

  it("bounds a very long sentence and refuses a bad range", () => {
    const long = `${"word ".repeat(200)}wrongg ${"word ".repeat(200)}`;
    const start = long.indexOf("wrongg");
    const found = mistakeContext(long, start, start + 6);
    expect(found && found.context.length <= 400).toBe(true);
    expect(found?.context.slice(found!.spanStart, found!.spanStart + 6)).toBe("wrongg");
    expect(mistakeContext("short", 3, 99)).toBeNull();
  });
});
