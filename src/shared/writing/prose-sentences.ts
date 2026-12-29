// The sentences of a text that a check may be asked about.
import { CHECK_BATCH_MAX_TEXT_LENGTH } from "./check-pipeline";
import { CHECK_LANGUAGES } from "./check-languages";
import { checkedText } from "./checked-text";
import { splitSentences, type Sentence } from "./text";

// A letter or a digit: text without one ("...", "-") is not a sentence.
const HAS_WORD = /[\p{L}\p{N}]/u;

// The server knows which languages the learner chose; the page does not.
const ANY_LANGUAGE = CHECK_LANGUAGES.map(({ code }) => code);

// Every sentence of prose the server accepts, whatever its length and whether
// or not it has its end punctuation yet.
export function proseSentences(text: string): Sentence[] {
  const { sentences, starts } = checkedText(text, ANY_LANGUAGE);
  return sentences.filter(
    (sentence) =>
      starts.has(sentence.start) &&
      HAS_WORD.test(sentence.text) &&
      sentence.text.length <= CHECK_BATCH_MAX_TEXT_LENGTH &&
      splitSentences(sentence.text).length === 1,
  );
}
