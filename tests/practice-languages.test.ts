import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PRACTICE_LANGUAGE_CODES,
  getPracticeLanguageOptions,
  isKnownLanguageCode,
  normalizeLanguageCode,
  practiceLanguageLabel,
} from "@/shared/practice-languages";

const EXPECTED_LABEL = (code: string) =>
  new Intl.DisplayNames([code], { type: "language" }).of(code);

describe("practice languages", () => {
  it("lists at least forty common languages with unique subtags", () => {
    expect(PRACTICE_LANGUAGE_CODES.length).toBeGreaterThanOrEqual(40);
    expect(new Set(PRACTICE_LANGUAGE_CODES).size).toBe(PRACTICE_LANGUAGE_CODES.length);
    for (const code of PRACTICE_LANGUAGE_CODES) {
      expect(code).toMatch(/^[a-z]{2,3}$/);
      expect(isKnownLanguageCode(code)).toBe(true);
    }
  });

  it("returns at least thirty options with no translation placeholder", () => {
    const options = getPracticeLanguageOptions("en-US");
    expect(options.length).toBeGreaterThanOrEqual(30);
    expect(new Set(options.map((option) => option.code)).size).toBe(options.length);
    for (const option of options) {
      expect(option.code).toMatch(/^[a-z]{2,3}$/);
    }
  });

  it("keeps server and first hydration labels deterministic until the browser locale is available", () => {
    const options = getPracticeLanguageOptions(null);
    expect(options.every((option) => option.label === option.code)).toBe(true);
    expect(options.every((option) => /^[\x00-\x7F]*$/.test(option.label))).toBe(true);
  });

  it("puts the browser language first and keeps the rest of the list", () => {
    const options = getPracticeLanguageOptions("fr-CA");
    expect(options[0].code).toBe("fr");
    expect(options.map((option) => option.code)).toEqual([
      "fr",
      ...PRACTICE_LANGUAGE_CODES.filter((code) => code !== "fr"),
    ]);
  });

  it("generates every visible name at runtime in its own language", () => {
    const options = getPracticeLanguageOptions("de-DE");
    for (const option of options) {
      expect(option.label).toBe(EXPECTED_LABEL(option.code));
    }
    expect(options[0].label).toBe(EXPECTED_LABEL("de"));
  });

  it("includes a valid browser language missing from the common list first", () => {
    expect(PRACTICE_LANGUAGE_CODES).not.toContain("is");
    expect(isKnownLanguageCode("is")).toBe(true);
    const options = getPracticeLanguageOptions("is-IS");
    expect(options[0].code).toBe("is");
    expect(options[0].label).toBe(EXPECTED_LABEL("is"));
    expect(options.length).toBe(PRACTICE_LANGUAGE_CODES.length + 1);
    expect(options.slice(1).map((option) => option.code)).toEqual([
      ...PRACTICE_LANGUAGE_CODES,
    ]);
  });

  it("falls back to English for missing or invalid input", () => {
    for (const input of [undefined, null, "", "   ", "!!", "123", "not a locale"]) {
      expect(normalizeLanguageCode(input)).toBe("en");
      expect(getPracticeLanguageOptions(input)[0].code).toBe("en");
    }
  });

  it("normalizes region and script subtags to the primary language", () => {
    expect(normalizeLanguageCode("pt-BR")).toBe("pt");
    expect(normalizeLanguageCode("zh-Hans-CN")).toBe("zh");
    expect(normalizeLanguageCode("es_419")).toBe("es");
    expect(normalizeLanguageCode("EN")).toBe("en");
  });

  it("returns the raw code when display data is unavailable", () => {
    expect(practiceLanguageLabel("en")).toBe(EXPECTED_LABEL("en"));
  });

  it("keeps both source files ASCII-only", () => {
    for (const path of [
      fileURLToPath(new URL("../src/shared/practice-languages.ts", import.meta.url)),
      fileURLToPath(import.meta.url),
    ]) {
      expect(readFileSync(path, "utf8")).toMatch(/^[\x00-\x7F]*$/);
    }
  });
});
