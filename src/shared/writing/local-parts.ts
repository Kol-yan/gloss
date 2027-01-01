// The checker on this device reads at most 6,000 characters at once. A longer
// text goes to it in parts that end between sentences, so the whole of it is
// checked and no sentence is read in halves. An edit changes one part; the others
// keep their text, and with it the answer the page already has for them.
// Runtime imports stay relative, as in check-pipeline.ts.
import { splitSentences } from "./text";

export const MAX_LOCAL_PART = 6_000;
// A new part leaves room to write in before it has to be cut again.
const NEW_PART = 4_500;
const SMALL_PART = 1_000;

export type LocalPart = {
  text: string;
  start: number;
  /** Findings count from here to there. Only a text without a sentence end is
   * cut between two words; the words at such a cut may look wrong without being so. */
  from: number;
  to: number;
};

/** Whether `text` may be cut at `at` without cutting a sentence. */
function betweenSentences(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length || text[at - 1] === "\n" || text[at] === "\n") return true;
  const from = Math.max(0, at - SMALL_PART);
  return splitSentences(text.slice(from, at + SMALL_PART)).every((sentence) => from + sentence.end <= at || from + sentence.start >= at);
}

function cutAt(text: string): number {
  const piece = text.slice(0, NEW_PART);
  const line = piece.lastIndexOf("\n") + 1;
  if (line >= SMALL_PART) return line;
  const sentence = splitSentences(piece).at(-1)?.start ?? 0;
  if (sentence >= SMALL_PART) return sentence;
  const word = piece.search(/\S*$/u);
  return word >= SMALL_PART ? word : NEW_PART;
}

function cut(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MAX_LOCAL_PART) {
    const at = cutAt(rest);
    parts.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return rest ? [...parts, rest] : parts;
}

/** The parts of `text`. `previous` are the parts of the text before the edit. */
export function localParts(text: string, previous: readonly string[] = []): LocalPart[] {
  let texts = [text];
  if (text.length > MAX_LOCAL_PART) {
    let first = 0;
    let start = 0;
    while (first < previous.length && previous[first] && text.startsWith(previous[first], start)) start += previous[first++].length;
    let last = previous.length;
    let end = text.length;
    while (last > first && previous[last - 1] && end - previous[last - 1].length >= start && text.endsWith(previous[last - 1], end)) end -= previous[--last].length;
    // The edited part takes a neighbour along when it became a scrap, or when a
    // sentence now runs over their border.
    if (start < end || first < last) {
      while (first > 0 && (end - start < SMALL_PART || !betweenSentences(text, start))) start -= previous[--first].length;
      while (last < previous.length && (end - start < SMALL_PART || !betweenSentences(text, end))) end += previous[last++].length;
    }
    texts = [...previous.slice(0, first), ...cut(text.slice(start, end)), ...previous.slice(last)];
  }
  let start = 0;
  return texts.map((part) => {
    const at = start;
    start += part.length;
    const from = betweenSentences(text, at) ? 0 : Math.max(0, part.search(/\s/u));
    const to = betweenSentences(text, start) ? part.length : Math.max(from, part.search(/\S*\s*$/u));
    return { text: part, start: at, from, to };
  });
}
