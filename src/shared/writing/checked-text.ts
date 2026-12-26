// The one decision about what gloss checks: English sentences the person wrote
// (and sentences in a language they added). Code, data, logs, commands, quoted
// mail, other languages and lines without words are left alone.
//
// The web editor, the extension, the Mac webview and the server all ask here.
// Local rules, requests to AI, counts, underlines, Fix all, advice and words to
// learn follow the same answer. No model takes part in it.
// Runtime imports stay relative: the desktop build has no "@/" alias.
import { BASE_CHECK_LANGUAGE, CHECK_LANGUAGES, DEFAULT_CHECK_LANGUAGES, readLanguage, type Reading } from "./check-languages";
import { inlineItems, type TextRange } from "./inline-items";
import { keepsAnswers } from "./remembered";
import { splitSentences, type Sentence } from "./text";
import { foreignBlocks } from "./text-blocks";

type Part = {
  sentence: Sentence;
  /** Inside a block of code, data or quoted words, or without words. */
  left: boolean;
  reading: Reading;
};

export type CheckedText = {
  /** Every sentence of the text, as `splitSentences` returns them. */
  sentences: readonly Sentence[];
  /** Start offsets of the sentences to check. */
  starts: ReadonlySet<number>;
  /** The rest of the text: whole lines of code, and sentences left alone. */
  skipped: readonly TextRange[];
  /** Links, code and names inside checked sentences. They stay as written. */
  inline: readonly TextRange[];
};

const HAS_WORD = /\p{L}/u;
const NOTHING: Reading = { languages: [] };

type Analysis = { parts: readonly Part[]; sentences: readonly Sentence[]; blocks: readonly TextRange[]; inline: readonly TextRange[]; paragraphs: readonly number[] };

function analyze(text: string, sentences: readonly Sentence[]): Analysis {
  const blocks = foreignBlocks(text);
  const inline: TextRange[] = [];
  const paragraphs: number[] = [];
  let block = 0;
  let paragraph = 0;
  let end = 0;
  const parts = sentences.map((sentence): Part => {
    if (/\n\s*\n|\r\n\s*\r\n/u.test(text.slice(end, sentence.start))) paragraph += 1;
    end = sentence.end;
    while (block < blocks.length && blocks[block].end <= sentence.start) block += 1;
    const left = block < blocks.length && blocks[block].start < sentence.end;
    // Prose before and after a script does not share its paragraph.
    if (left) paragraph += 1;
    paragraphs.push(paragraph);
    if (left) return { sentence, left, reading: NOTHING };
    let own = sentence.text;
    for (const item of inlineItems(sentence.text)) {
      inline.push({ start: sentence.start + item.start, end: sentence.start + item.end });
      own = own.slice(0, item.start) + " ".repeat(item.end - item.start) + own.slice(item.end);
    }
    return HAS_WORD.test(own) ? { sentence, left, reading: readLanguage(own) } : { sentence, left: true, reading: NOTHING };
  });
  return { parts, sentences, blocks, inline, paragraphs };
}

// How far a sentence that says too little looks for one that says enough.
const NEIGHBOR_DISTANCE = 2;

/** The languages each part reads as. An unclear one follows its neighbors in
 * the same paragraph. "other" is a language that cannot be chosen; an empty
 * list means nobody can tell, which is never English. */
function languagesOf({ parts, paragraphs }: Analysis): (readonly string[])[] {
  const near = (index: number, step: number): readonly string[] | null => {
    for (let distance = 1; distance <= NEIGHBOR_DISTANCE; distance += 1) {
      const at = index + step * distance;
      if (paragraphs[at] !== paragraphs[index]) return null;
      if (parts[at].reading.languages.length > 0 && !parts[at].reading.loose) return parts[at].reading.languages;
    }
    return null;
  };
  return parts.map(({ left, reading }, index) => {
    if (left || (reading.languages.length > 0 && !reading.loose)) return reading.languages;
    const before = near(index, -1);
    const after = near(index, 1);
    const agreed = before && after ? before.filter((language) => after.includes(language)) : before ?? after ?? [];
    if (reading.loose) return agreed.length > 0 ? agreed : reading.languages;
    if (!reading.foreign) return agreed;
    const named = agreed.filter((language) => language !== BASE_CHECK_LANGUAGE);
    return named.length > 0 ? named : ["other"];
  });
}

// One text is asked about many times while it is on screen.
const RECENT = 4;
const recent: { text: string; analysis: Analysis; languages: (readonly string[])[] }[] = [];

function analysisOf(text: string) {
  const at = recent.findIndex((entry) => entry.text === text);
  const entry = at >= 0 ? recent.splice(at, 1)[0] : (() => {
    const analysis = analyze(text, splitSentences(text));
    return { text, analysis, languages: languagesOf(analysis) };
  })();
  if (!keepsAnswers()) return entry;
  recent.unshift(entry);
  recent.length = Math.min(recent.length, RECENT);
  return entry;
}

/** What to check in `text`, for a person who chose these languages. */
export function checkedText(text: string, languages: readonly string[] = DEFAULT_CHECK_LANGUAGES): CheckedText {
  const { analysis, languages: found } = analysisOf(text);
  const { sentences, blocks, inline } = analysis;
  const inside = sentences.map((_, index) => found[index].some((language) => languages.includes(language)));
  const starts = new Set(sentences.filter((_, index) => inside[index]).map(({ start }) => start));
  const skipped = [...blocks, ...sentences.filter(({ start }) => !starts.has(start)).map(({ start, end }) => ({ start, end }))]
    .sort((a, b) => a.start - b.start || b.end - a.end);
  return { sentences, starts, skipped, inline };
}

/**
 * Whether a fix may change this range of the text. It never reaches into a part
 * that is left alone. A link or a piece of code inside the range has to come
 * back unchanged in `replacement`.
 */
export function mayChange(
  text: string, checked: Pick<CheckedText, "skipped" | "inline" | "sentences" | "starts">,
  fix: { start: number; end: number; replacement: string },
): boolean {
  const touches = (range: TextRange) => fix.start < range.end && range.start < fix.end;
  if (checked.skipped.some(touches)) return false;
  // The space after a sentence belongs to it.
  const before = checked.sentences.filter(({ start }) => start <= fix.start).pop();
  if (before && !checked.starts.has(before.start)) return false;
  return keepsInline(text, checked.inline, fix);
}

/** Whether a fix gives back every link and piece of code inside its range. */
export function keepsInline(text: string, inline: readonly TextRange[], fix: { start: number; end: number; replacement: string }): boolean {
  let from = 0;
  for (const item of inline) {
    if (fix.start >= item.end || item.start >= fix.end) continue;
    if (item.start < fix.start || item.end > fix.end) return false;
    const at = fix.replacement.indexOf(text.slice(item.start, item.end), from);
    if (at < 0) return false;
    from = at + item.end - item.start;
  }
  return true;
}

/** `text` with spaces in place of everything that is not checked. Offsets stay,
 * so an emoji becomes two spaces. */
export function onlyChecked(text: string, languages: readonly string[] = DEFAULT_CHECK_LANGUAGES): string {
  return masked(text, checkedText(text, languages).skipped);
}

/** The parts where a word is no use of a learned English word: code, quoted
 * words, other languages. A piece too short to tell is not one of them, because
 * a learned word can stand alone in a field. */
export function notOwnUse(text: string): TextRange[] {
  const { analysis, languages } = analysisOf(text);
  const foreign = analysis.parts.filter(({ left }, index) =>
    left || (languages[index].length > 0 && !languages[index].includes(BASE_CHECK_LANGUAGE)));
  return [...analysis.blocks, ...foreign.map(({ sentence: { start, end } }) => ({ start, end }))]
    .sort((a, b) => a.start - b.start || b.end - a.end);
}

/** `text` with only the parts where learned words count. Offsets stay. */
export const forOwnUse = (text: string): string => masked(text, notOwnUse(text));

function masked(text: string, ranges: readonly TextRange[]): string {
  if (ranges.length === 0) return text;
  let result = "";
  let at = 0;
  for (const { start, end } of ranges) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    result += text.slice(at, from) + text.slice(from, end).replace(/[^\n]/g, " ");
    at = end;
  }
  return result + text.slice(at);
}

/** The links, code and names inside the given sentences. */
export function inlineIn(sentences: readonly Sentence[]): TextRange[] {
  return sentences.flatMap(({ start, text }) => inlineItems(text).map((item) => ({ start: start + item.start, end: start + item.end })));
}

/**
 * The same decision for sentences that arrive without the text around them, as
 * the server gets them. It says no only where a client cannot have said yes: a
 * sentence that is unclear here may have had English neighbors there.
 */
export function sentencesToCheck(sentences: readonly string[], languages: readonly string[]): boolean[] {
  let start = 0;
  const positions = sentences.map((text, index): Sentence => {
    const position = { index, start, end: start + text.length, text };
    start = position.end + 1;
    return position;
  });
  const analysis = analyze(sentences.join("\n"), positions);
  const found = languagesOf(analysis);
  return analysis.parts.map(({ left, reading }, index) => !left
    && (found[index].some((language) => languages.includes(language)) || reading.loose || (reading.languages.length === 0 && !reading.foreign)));
}

/**
 * The languages of `text` that stay unchecked because nobody chose them, in
 * order of appearance: codes, "other" for a language that cannot be chosen, and
 * null for a sentence that fits several. Code and unclear lines are no language.
 */
export function leftOutLanguages(text: string, languages: readonly string[]): Array<string | null> {
  const out = new Set<string | null>();
  for (const found of analysisOf(text).languages) {
    if (found.length === 0 || found.some((language) => languages.includes(language))) continue;
    const choices = found.filter((language) => CHECK_LANGUAGES.some(({ code }) => code === language));
    out.add(choices.length === 1 ? choices[0] : choices.length === 0 ? "other" : null);
  }
  return Array.from(out);
}
