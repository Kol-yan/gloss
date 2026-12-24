import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import PageError from "@/app/error";
import EditorError from "@/app/editor/error";
import NotFound from "@/app/not-found";
import PracticeError from "@/app/practice/error";
import { LanguageNote } from "@/features/editor/language-note";

vi.mock("@/app/globals.css", () => ({}));

describe("error pages", () => {
  it.each([
    [PageError, 'href="/"', "Please try again in a moment."],
    [PracticeError, 'href="/editor"', "Your checked answers are saved."],
    [EditorError, 'href="/"', "Your text is kept in this tab."],
  ])("offers a retry and a way back without the error's own text", (Page, link, sentence) => {
    const html = renderToStaticMarkup(createElement(Page, { error: new Error("private detail"), retry: () => undefined }));
    expect(html).toContain("Try again");
    expect(html).toContain(link);
    expect(html).toContain(sentence);
    expect(html).not.toContain("private detail");
  });

  it("says that an address leads nowhere and links to the start page", () => {
    const html = renderToStaticMarkup(createElement(NotFound));
    expect(html).toContain("There is nothing here.");
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/install"');
  });
});

describe("language note", () => {
  const text = (languages: Array<string | null>) =>
    renderToStaticMarkup(createElement(LanguageNote, { languages })).replace(/<[^>]+>/g, "").replace("&#x27;", "'");

  it("names what is not selected, and offers Settings only when that helps", () => {
    expect(text([])).toBe("");
    expect(text(["ru"])).toBe("Russian isn't selected for checking. Choose languages");
    expect(text(["ru", "de", "other"])).toBe("Russian and German aren't selected for checking. Choose languages");
    expect(text([null])).toBe("This language isn't selected for checking. Choose languages");
    expect(text(["other"])).toBe("gloss can't check this language yet.");
  });
});
