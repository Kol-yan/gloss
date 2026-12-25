// The learner's own dictionary: words gloss must not mark as mistakes. One
// list serves the Mac app, the browser extension and the editor. The Mac app's
// engine keeps it, and every surface applies it with this module.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import type { Suggestion } from "../contracts";
import { diffSentenceWords, type WordPart } from "../suggestions/sentence-groups";
import { looksLikeFix } from "./word-distance";

/** Two full lists of the earlier limit (5,000 words each) fit together. */
export const MAX_DICTIONARY_WORDS = 10_000;
export const MAX_DICTIONARY_WORD_LENGTH = 64;
const DICTIONARY_WORD = /^\p{L}[\p{L}\p{M}]*(?:['\u2019-][\p{L}\p{M}]+)*$/u;
const WORD = /[\p{L}\p{M}\p{N}]+(?:['\u2019\u2010\u2011-][\p{L}\p{M}\p{N}]+)*/gu;

/** The word as the list shows it, or null when it is not one word. */
export function cleanDictionaryWord(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const word = value.trim().normalize("NFC");
  return word.length <= MAX_DICTIONARY_WORD_LENGTH && DICTIONARY_WORD.test(word) ? word : null;
}

/** Two spellings with one key are the same word: case and the kind of
 * apostrophe do not matter. */
export function dictionaryKey(word: string): string {
  return word.trim().normalize("NFC").replace(/\u2019/gu, "'").toLocaleLowerCase("en");
}

/** Every word of every list once, in the spelling seen first, sorted. Nothing
 * is cut off: a caller with a limit checks the length itself. */
export function mergeDictionaryWords(...lists: readonly unknown[]): string[] {
  const words = new Map<string, string>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const value of list) {
      const word = cleanDictionaryWord(value);
      if (word && !words.has(dictionaryKey(word))) words.set(dictionaryKey(word), word);
    }
  }
  return [...words.values()].sort((a, b) => a.localeCompare(b, "en"));
}

const keysOf = new WeakMap<readonly string[], ReadonlySet<string>>();

/** The keys of a list. A list is replaced, never changed, so they are kept. */
export function dictionaryKeys(words: readonly string[]): ReadonlySet<string> {
  let keys = keysOf.get(words);
  if (!keys) {
    keys = new Set(words.filter((word) => typeof word === "string").map(dictionaryKey));
    keysOf.set(words, keys);
  }
  return keys;
}

type Fix = Pick<Suggestion, "original" | "replacement" | "origin">;

/**
 * Takes the dictionary's words out of a list of fixes, whoever made them: the
 * rules on this device or the AI. A fix that only respells such a word goes. A
 * longer one, such as a rewritten sentence, keeps its other changes and leaves
 * the word as it was written.
 */
export function respectDictionary<T extends Fix>(fixes: readonly T[], words: readonly string[]): T[] {
  const keys = dictionaryKeys(words);
  if (keys.size === 0) return [...fixes];
  return fixes.flatMap((fix) => {
    if (fix.origin === "learning" || !wordsOf(fix.original).some((word) => keys.has(dictionaryKey(word)))) return [fix];
    const replacement = keepWords(fix, keys);
    if (replacement === fix.original) return [];
    return [replacement === fix.replacement ? fix : { ...fix, replacement }];
  });
}

function wordsOf(text: string): string[] {
  return text.match(WORD) ?? [];
}

function keepWords(fix: Fix, keys: ReadonlySet<string>): string {
  const only = wordsOf(fix.original);
  if (only.length === 1 && fix.original.trim() === only[0]) {
    // An article before the word or an ending after an apostrophe leaves the
    // word itself alone, and so does taking out a repeated word.
    const after = wordsOf(fix.replacement);
    const kept = after.length === 0 || after.some((word) => word === only[0] || /^['\u2019]/u.test(word.slice(only[0].length)) && word.startsWith(only[0]));
    return kept ? fix.replacement : fix.original;
  }
  const parts = diffSentenceWords(fix.original, fix.replacement);
  return parts.map((part, index) => {
    if (part.kind === "removed") return "";
    const before = parts[index - 1];
    return part.kind === "inserted" && before?.kind === "removed" ? restore(before, part, keys) : part.text;
  }).join("");
}

// Puts each dictionary word back over the new word that respells it.
function restore(removed: WordPart, inserted: WordPart, keys: ReadonlySet<string>): string {
  const own = wordsOf(removed.text).filter((word) => keys.has(dictionaryKey(word)));
  return inserted.text.replace(WORD, (word) => {
    const at = own.findIndex((mine) => mine !== word && looksLikeFix(mine, word));
    return at < 0 ? word : own.splice(at, 1)[0];
  });
}
