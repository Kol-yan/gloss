// The last look at advice before anybody sees it. Advice is wording the person
// may take in place of their own: a clearer version of a sentence, or one of
// their words to learn. The text it would leave behind goes through the check
// on this device, the same for the website, the extension and the Mac app and
// the same for an answer that was stored long ago. A mistake in it is fixed;
// when that is not certain, the advice is not shown.
//
// Runtime imports are relative on purpose: the desktop Vite build has no "@/"
// alias. No React and no DOM in here.
import type { Suggestion } from "../contracts";
import { respectDictionary } from "./dictionary";
import { completeThirdPersonNegativePair } from "./local-fixes";
import { splitSentences, type Sentence } from "./text";

/** The check of this device; null when it did not answer. */
export type AdviceLint = (text: string) => Promise<readonly Suggestion[] | null>;

const MAX_REMEMBERED = 300;
const LINT_TRIES = 3;

const WORD = /[\p{L}\p{M}\p{N}]+(?:['’-][\p{L}\p{M}\p{N}]+)*/gu;
// Words that carry the grammar of a sentence rather than its content.
const SMALL_WORDS = new Set((
  "a an the this that these those there it its and or but so to of in on at by for from with as if than then "
  + "into over up out off about is are was were be been being am do does did have has had will would can could "
  + "i you he she we they me him her us them my your his our their i'd i'm i'll i've we'd we'll you'd it's"
).split(" "));
const MIN_NEW_CONTENT_WORDS = 3;

const wordsOf = (text: string): string[] => text.toLowerCase().replace(/’/gu, "'").match(WORD) ?? [];

function changedWords(before: readonly string[], after: readonly string[]): number {
  let previous = new Array<number>(after.length + 1).fill(0);
  for (const word of before) {
    const row = [0];
    after.forEach((other, index) => {
      row.push(word === other ? previous[index] + 1 : Math.max(previous[index + 1], row[index]));
    });
    previous = row;
  }
  return before.length + after.length - 2 * previous[after.length];
}

/** Whether `rewritten` only swaps a word or two: "I want to" for "I'd like
 * to". A sentence that needs no more than that was fine as it stood. */
export function isWordSwap(sentence: string, rewritten: string): boolean {
  const before = wordsOf(sentence);
  const after = wordsOf(rewritten);
  if (after.length < before.length) return false;
  const content = (list: readonly string[]) => list.filter((word) => !SMALL_WORDS.has(word));
  return changedWords(content(before), content(after)) < MIN_NEW_CONTENT_WORDS;
}

const isSpelling = (finding: Suggestion): boolean => Boolean(finding.candidates?.length);

function applyAll(text: string, fixes: readonly Suggestion[]): string | null {
  let result = "";
  let at = 0;
  for (const fix of [...fixes].sort((a, b) => a.start - b.start || a.end - b.end)) {
    // Two fixes of the same words: which one is right is not certain.
    if (fix.start < at) return null;
    result += text.slice(at, fix.start) + fix.replacement;
    at = fix.end;
  }
  return result + text.slice(at);
}

export class AdviceCheck {
  private readonly found = new Map<string, readonly Suggestion[]>();
  private readonly asked = new Set<string>();
  private readonly lint: AdviceLint;
  private readonly changed: () => void;

  /** `changed` runs when an answer arrived and `review` may show more. */
  constructor(lint: AdviceLint, changed: () => void) {
    this.lint = lint;
    this.changed = changed;
  }

  /**
   * The suggestions of `text` without the advice that is not ready to be seen:
   * still being checked, wrong, or no better than the sentence. Corrections
   * pass through. Never waits: see `changed`.
   */
  review(text: string, suggestions: readonly Suggestion[], dictionary: readonly string[] = []): Suggestion[] {
    let sentences: Sentence[] | undefined;
    return suggestions.flatMap((item) => {
      if (item.source !== "ai" || item.category === "error" || item.original === item.replacement) return [item];
      sentences ??= splitSentences(text);
      const sentence = sentences.find((part) => part.start <= item.start && item.end <= part.end);
      if (!sentence) return [];
      const whole = item.start === sentence.start && item.end === sentence.end;
      if (whole && item.origin !== "learning") {
        const replacement = this.clean(sentence.text, item.replacement, dictionary);
        if (replacement === null || replacement === sentence.text || isWordSwap(sentence.text, replacement)) return [];
        return [replacement === item.replacement ? item : { ...item, replacement }];
      }
      const result = sentence.text.slice(0, item.start - sentence.start) + item.replacement
        + sentence.text.slice(item.end - sentence.start);
      return this.addsNoMistake(sentence.text, result, dictionary) ? [item] : [];
    });
  }

  // Null while the answer is on its way.
  private mistakes(text: string, sentence: string, dictionary: readonly string[]): Suggestion[] | null {
    const found = this.found.get(text);
    if (!found) {
      void this.ask(text);
      return null;
    }
    const own = new Set(wordsOf(sentence));
    // A name or a term the person wrote is not a mistake of the advice.
    return respectDictionary(found, dictionary).filter((finding) => finding.category === "error"
      && !(isSpelling(finding) && wordsOf(finding.original).every((word) => own.has(word))));
  }

  private clean(sentence: string, text: string, dictionary: readonly string[]): string | null {
    const mistakes = this.mistakes(text, sentence, dictionary);
    if (mistakes === null) return null;
    if (mistakes.length === 0) return text;
    // A word the checker does not know has no certain fix.
    if (mistakes.some((fix) => fix.meaningChange || isSpelling(fix))) return null;
    const fixed = applyAll(text, mistakes.map((fix) => completeThirdPersonNegativePair(text, fix)));
    return fixed !== null && this.mistakes(fixed, sentence, dictionary)?.length === 0 ? fixed : null;
  }

  // What was in the sentence before is not the doing of this advice.
  private addsNoMistake(sentence: string, result: string, dictionary: readonly string[]): boolean {
    const after = this.mistakes(result, sentence, dictionary);
    if (!after?.length) return after !== null;
    const before = this.mistakes(sentence, sentence, dictionary);
    return before !== null && after.every((finding) => before.some((known) =>
      known.original === finding.original && known.replacement === finding.replacement));
  }

  private async ask(text: string): Promise<void> {
    if (this.asked.has(text)) return;
    this.asked.add(text);
    let found: readonly Suggestion[] | null = null;
    for (let attempt = 0; attempt < LINT_TRIES && found === null; attempt += 1) {
      found = await this.lint(text).catch(() => null);
    }
    this.asked.delete(text);
    // Without an answer the advice stays hidden; the next review asks again.
    if (found === null) return;
    this.found.set(text, found);
    if (this.found.size > MAX_REMEMBERED) this.found.delete(this.found.keys().next().value!);
    this.changed();
  }
}
