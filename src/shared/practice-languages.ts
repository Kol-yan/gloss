// Language choices for the practice experience. Visible names are resolved by
// the browser at call time, so the repository never stores non-Latin scripts
// and the public-content check has nothing to reject.

export type PracticeLanguageOption = {
  code: string;
  label: string;
};

// Primary BCP-47 language subtags for the languages most common among people
// learning English. The browser language is placed ahead of this list at
// runtime, so the order here is only the fallback order.
export const PRACTICE_LANGUAGE_CODES = [
  "en",
  "es",
  "zh",
  "hi",
  "ar",
  "pt",
  "ru",
  "ja",
  "de",
  "fr",
  "ko",
  "it",
  "tr",
  "vi",
  "pl",
  "uk",
  "nl",
  "th",
  "id",
  "fa",
  "ur",
  "bn",
  "ta",
  "te",
  "ml",
  "sw",
  "ro",
  "el",
  "cs",
  "sv",
  "hu",
  "da",
  "fi",
  "no",
  "he",
  "ms",
  "tl",
  "my",
  "km",
  "ne",
  "si",
  "am",
  "az",
  "uz",
  "kk",
  "sr",
  "hr",
  "sk",
  "bg",
  "lt",
  "lv",
  "et",
  "sl",
  "ca",
  "af",
] as const;

const LANGUAGE_SUBTAG = /^[a-z]{2,3}$/;
const FALLBACK_LANGUAGE = "en";

function canonicalLanguageName(code: string): string | null {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(code);
    if (typeof name !== "string" || name.length === 0) return null;
    // Unknown but syntactically valid subtags echo themselves back.
    if (name.toLowerCase() === code.toLowerCase()) return null;
    return name;
  } catch {
    return null;
  }
}

/**
 * True when the primary subtag names a language the runtime can display.
 * Used to keep a browser language that is missing from the common list.
 */
export function isKnownLanguageCode(code: string): boolean {
  if (!LANGUAGE_SUBTAG.test(code)) return false;
  return canonicalLanguageName(code) !== null;
}

/**
 * Extracts the primary BCP-47 language subtag, for example "fr" from
 * "fr-CA". Missing, empty or unrecognized input falls back to English so the
 * caller always gets a selectable value.
 */
export function normalizeLanguageCode(input: string | null | undefined): string {
  if (typeof input !== "string") return FALLBACK_LANGUAGE;
  const primary = input.trim().split(/[-_]/)[0]?.toLowerCase() ?? "";
  return isKnownLanguageCode(primary) ? primary : FALLBACK_LANGUAGE;
}

/**
 * Visible name in the language itself, produced by the browser at runtime.
 * Falls back to the raw code when the runtime has no display data.
 */
export function practiceLanguageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames([code], { type: "language" }).of(code);
    if (typeof name === "string" && name.length > 0) return name;
  } catch {
    // Fall through to the raw code.
  }
  return code;
}

/**
 * Options for the language picker: the browser language first, then every
 * language from the common list. A valid browser language outside the list is
 * included at the top so the browser choice can still be preselected. The
 * separate "No translation" choice is not part of this list.
 */
export function getPracticeLanguageOptions(
  browserLocale: string | null | undefined,
): PracticeLanguageOption[] {
  const browserLanguage = normalizeLanguageCode(browserLocale);
  const codes: string[] = [browserLanguage];

  for (const code of PRACTICE_LANGUAGE_CODES) {
    if (!codes.includes(code)) codes.push(code);
  }

  // The server and browser can ship different ICU display-name data. During
  // server rendering and the first hydration pass, keep labels ASCII and
  // deterministic; use the browser's own-language names after its locale is
  // available through useSyncExternalStore.
  return codes.map((code) => ({ code, label: browserLocale ? practiceLanguageLabel(code) : code }));
}
