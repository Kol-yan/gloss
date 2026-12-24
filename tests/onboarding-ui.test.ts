import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Onboarding, ONBOARDING_STEPS, NO_TRANSLATION_LANGUAGE, resolveTranslationLanguage, type OnboardingStep } from "@/features/onboarding/onboarding";
import { BrandLockup, BrandName } from "@/components/brand";
import type { WordCheckResponse } from "@/shared/contracts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));
const round: WordCheckResponse = {
  entries: [
    { id: "one", text: "reluctant", level: "B2", definition: "not willing to do something", example: "She was reluctant to ask for help.", answer: "know_unused" },
    { id: "two", text: "thorough", level: "B2", definition: "complete and careful", answer: null },
  ], roundSize: 2, answered: 1, completed: false, level: "B2",
};
const render = (step: OnboardingStep, data = round) => renderToStaticMarkup(createElement(Onboarding, { initialStep: step, initialRound: data }));

describe("onboarding screens", () => {
  it("renders each of the five onboarding steps in one window without a Skip action", () => {
    for (const step of ONBOARDING_STEPS) {
      const html = render(step);
      expect(html).toContain('aria-label="Get started with gloss"');
      expect(html).toContain(`data-step="${step}"`);
      expect(html).not.toMatch(/>Skip/);
    }
  });
  it("offers the four F1 level groups in descending order and a quiet unsure action", () => {
    const html = render("level");
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html.indexOf("Proficient or native")).toBeLessThan(html.indexOf("Advanced"));
    expect(html.indexOf("Advanced")).toBeLessThan(html.indexOf("Intermediate"));
    expect(html.indexOf("Intermediate")).toBeLessThan(html.indexOf("Elementary"));
    expect(html).toContain("Not sure? The word check will tell.");
  });
  it("offers runtime language choices and no translation on the existing level step", () => {
    const html = render("level");
    expect(html).toContain('name="translation-language"');
    expect(html).toContain("Your language");
    const select = html.slice(html.indexOf("<select"), html.indexOf("</select>") + "</select>".length);
    const options = select.match(/<option/g) ?? [];
    expect(options.length).toBeGreaterThanOrEqual(31);
    expect(select).toMatch(/value="en"[^>]*>en<\/option>/);
    expect(select).toContain(`value="${NO_TRANSLATION_LANGUAGE}"`);
    expect(select).toContain(">No translation</option>");
  });
  it("prefers a saved translation language and falls back to the browser language", () => {
    expect(resolveTranslationLanguage("fr-CA", "de-DE")).toBe("fr");
    expect(resolveTranslationLanguage(null, "de-DE")).toBe("de");
    expect(resolveTranslationLanguage(undefined, undefined)).toBe(NO_TRANSLATION_LANGUAGE);
    expect(resolveTranslationLanguage(null, "en-US")).toBe(NO_TRANSLATION_LANGUAGE);
    // An explicitly saved English preference is a valid old setting and is kept.
    expect(resolveTranslationLanguage("en", "de-DE")).toBe("en");
    expect(resolveTranslationLanguage(NO_TRANSLATION_LANGUAGE, "de-DE")).toBe(NO_TRANSLATION_LANGUAGE);
  });
  it("uses real words and examples, accessible answers, and no invented IPA", () => {
    const wordCheck = { ...round, entries: [{ ...round.entries[0], ipa: "/rɪˈlʌktənt/", answer: null }], roundSize: 1, answered: 0 };
    const html = render("check", wordCheck);
    expect(html).toContain("reluctant");
    expect(html).toContain("She was reluctant to ask for help.");
    expect(html).toContain('aria-label="US IPA: /rɪˈlʌktənt/"');
    expect(html).toContain("/rɪˈlʌktənt/");
    expect(html).toContain("Pronounce reluctant");
    expect(html).not.toMatch(/IPA\s+unavailable/i);
    expect(html.match(/type="radio"/g)).toHaveLength(4);
    expect(html).toContain('role="progressbar"');
    // An answer advances immediately; there is no separate Next step.
    expect(html).not.toMatch(/>Next<\/button>/);
    expect(html).toContain('type="radio" name="word-answer"');

    const missing = render("check", { ...wordCheck, entries: [{ ...wordCheck.entries[0], ipa: null }] });
    expect(missing).not.toMatch(/IPA\s+unavailable/i);
  });
  it("puts only known but unused words on the line", () => {
    const html = render("map");
    expect(html).toContain('class="wl-chip">reluctant');
    expect(html).not.toContain('class="wl-chip">thorough');
    expect(html).toContain("Why these first?");
    const empty = render("map", { ...round, entries: [{ ...round.entries[0], answer: "use" }] });
    expect(empty).not.toContain("words you know but don");
    expect(empty).toContain("find more words to practice");
  });
  it("starts practice from the word map with one action and no separate continue step", () => {
    const html = render("map");
    expect(html).toMatch(/class="onb-next"[^>]*>Start first practice</);
    expect(html).not.toMatch(/class="onb-next"[^>]*>Continue</);
    const empty = render("map", { ...round, entries: [{ ...round.entries[0], answer: "use" }] });
    expect(empty).toMatch(/class="onb-next"[^>]*>Open practice</);
  });
  it("provides the closing bar and practice action, with no tools shortcut on the morph", () => {
    const html = render("ready");
    expect(html).toContain('aria-label="First practice: 8 words"');
    expect(html.match(/<i><\/i>/g)).toHaveLength(8);
    expect(html).toContain("Start first practice");
    expect(html).not.toContain("/settings#tools");
    expect(html).not.toContain("Set up your tools");
  });
  it("does not promise eight words when the check has no words on the line", () => {
    const html = render("ready", { ...round, entries: [{ ...round.entries[0], answer: "use" }] });
    expect(html).toContain("Open practice");
    expect(html).toContain("Add words while you write");
    expect(html).not.toContain("8 words, about 6 minutes");
  });
  it("uses a tile whenever the mark and name appear together", () => {
    const html = renderToStaticMarkup(createElement(BrandLockup));
    expect(html).toContain('class="brand-tile"');
    expect(html).toContain('class="brand-name"');
    expect(renderToStaticMarkup(createElement(BrandName))).toContain('class="brand-word"');
  });
});
