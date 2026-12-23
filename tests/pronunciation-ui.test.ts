import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";

const WORD = "resilient";
const IPA = "/rɪˈzɪliənt/";

describe("vocabulary pronunciation surfaces", () => {
  it("shows IPA and an explicit accessible button for a single word", () => {
    const html = renderToStaticMarkup(createElement(VocabularyPronunciation, { text: WORD, ipa: IPA }));
    expect(html).toContain(IPA);
    expect(html).toContain(`Pronounce ${WORD}`);
    expect(html).toContain('type="button"');
    expect(html).toContain("Loading voice");
    expect(html).toContain('disabled=""');
  });

  it("suppresses pronunciation controls and IPA for phrases", () => {
    expect(renderToStaticMarkup(createElement(VocabularyPronunciation, { text: "push back", ipa: IPA }))).toBe("");
    expect(renderToStaticMarkup(createElement(VocabularyPronunciation, { text: "", ipa: IPA }))).toBe("");
  });

  it("shows the transcription and audio of a phrase on the practice answer card only", () => {
    const html = renderToStaticMarkup(createElement(VocabularyPronunciation, { text: "action item", ipa: "/\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m/", allowPhrase: true }));
    expect(html).toContain("US IPA: /\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m/");
    expect(html).toContain("Pronounce action item");
    // Other surfaces stay word-only.
    expect(renderToStaticMarkup(createElement(VocabularyPronunciation, { text: "action item", ipa: "/\u02c8\u00e6k\u0283\u0259n \u02c8a\u026at\u0259m/" }))).toBe("");
  });

  it("does not invent IPA when it is missing or invalid", () => {
    const missing = renderToStaticMarkup(createElement(VocabularyPronunciation, { text: WORD }));
    expect(missing).toContain(`Pronounce ${WORD}`);
    expect(missing).not.toMatch(/IPA\s+unavailable/i);
    expect(missing).not.toContain("IPA:");
    const phraseWithoutIpa = renderToStaticMarkup(createElement(VocabularyPronunciation, { text: "push back", allowPhrase: true }));
    // A phrase on the practice answer card still gets its audio; no IPA is invented.
    expect(phraseWithoutIpa).toContain("Pronounce push back");
    expect(phraseWithoutIpa).not.toContain("IPA");
    const invalid = renderToStaticMarkup(createElement(VocabularyPronunciation, { text: WORD, ipa: "A pronunciation explanation" }));
    expect(invalid).not.toContain("A pronunciation explanation");
    expect(invalid).not.toContain("IPA:");
  });

});
