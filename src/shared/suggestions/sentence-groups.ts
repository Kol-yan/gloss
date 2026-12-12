// Groups word-level AI error hunks that fall in the same sentence into one
// sentence suggestion. Applying all hunks of a sentence reproduces its
// corrected text, so fixes can be applied in any order on the original text.
import { splitSentences } from "@/shared/writing/text";

export type Hunk = { start: number; end: number; original: string; replacement: string };

export type SentenceGroup = {
  start: number;
  end: number;
  text: string;
  hunks: Hunk[];
  corrected: string;
};

function reconstruct(sentenceText: string, base: number, hunks: Hunk[]): string {
  const ordered = [...hunks].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let cursor = base;
  for (const hunk of ordered) {
    if (hunk.start < cursor || hunk.end < hunk.start) continue;
    out += sentenceText.slice(cursor - base, hunk.start - base);
    out += hunk.replacement;
    cursor = hunk.end;
  }
  out += sentenceText.slice(cursor - base);
  return out;
}

export function groupSentenceHunks(text: string, hunks: Hunk[]): SentenceGroup[] {
  const sentences = splitSentences(text);
  return sentences.flatMap((sentence) => {
    const inside = hunks.filter(
      (hunk) => hunk.start >= sentence.start && hunk.end <= sentence.end,
    );
    if (!inside.length) return [];
    return [{
      start: sentence.start,
      end: sentence.end,
      text: sentence.text,
      hunks: [...inside].sort((a, b) => a.start - b.start || a.end - b.end),
      corrected: reconstruct(sentence.text, sentence.start, inside),
    }];
  });
}

export function correctedText(sentenceText: string, base: number, hunks: Hunk[]): string {
  return reconstruct(sentenceText, base, hunks);
}

export type WordPart = { text: string; kind: "same" | "removed" | "inserted" };

// Word-level diff of original vs corrected for the sentence card: removed
// words render struck through, inserted words render bold.
const SENTENCE_TOKEN = /\p{N}+(?:[.,]\p{N}+)+|[\p{L}\p{M}\p{N}]+(?:['’‐‑-][\p{L}\p{M}\p{N}]+)*|\s+|[\s\S]/gu;

function sentenceTokens(text: string): string[] {
  return text.match(SENTENCE_TOKEN) ?? [];
}

function containsWordCharacter(text: string): boolean {
  return /[\p{L}\p{M}\p{N}]/u.test(text);
}

export function sameWordsIgnoringPunctuation(original: string, corrected: string): boolean {
  const words = (text: string) => sentenceTokens(text).filter((token) => /^[\p{L}\p{M}\p{N}]/u.test(token));
  const a = words(original);
  const b = words(corrected);
  return a.length === b.length && a.every((word, index) => word === b[index]);
}

export function whitespaceActionLabel(original: string, corrected: string): string | null {
  if (original === corrected || original.replace(/\s/gu, "") !== corrected.replace(/\s/gu, "")) return null;
  const difference = corrected.length - original.length;
  if (difference < 0) return difference === -1 ? "Remove the extra space" : "Remove the extra spaces";
  if (difference > 0) return difference === 1 ? "Add a space" : "Add spaces";
  return "Fix the spacing";
}

export function changedWordsNeedSeparator(
  previous: { kind: string; text: string },
  current: { kind: string; text: string },
): boolean {
  const oppositeChanges = (previous.kind === "removed" && current.kind === "inserted")
    || (previous.kind === "inserted" && current.kind === "removed");
  return oppositeChanges && /\S$/u.test(previous.text) && /^\S/u.test(current.text)
    && containsWordCharacter(previous.text) && containsWordCharacter(current.text);
}

export function diffSentenceWords(original: string, corrected: string): WordPart[] {
  if (original === corrected) return original ? [{ kind: "same", text: original }] : [];
  const a = sentenceTokens(original);
  const b = sentenceTokens(corrected);
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const parts: WordPart[] = [];
  let i = 0;
  let j = 0;
  const push = (text: string, kind: WordPart["kind"]) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.kind === kind) last.text += text;
    else parts.push({ text, kind });
  };
  while (i < n && j < m) {
    if (a[i] === b[j]) { push(a[i], "same"); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { push(a[i], "removed"); i++; }
    else { push(b[j], "inserted"); j++; }
  }
  while (i < n) { push(a[i], "removed"); i++; }
  while (j < m) { push(b[j], "inserted"); j++; }
  return joinAdjacentChanges(refineWhitespace(parts));
}

// Keep identical edge whitespace outside the two alternatives.
export function diffPhraseWhitespace(original: string, corrected: string): WordPart[] {
  let start = 0;
  let originalEnd = original.length;
  let correctedEnd = corrected.length;
  while (start < originalEnd && start < correctedEnd
    && original[start] === corrected[start] && /\s/u.test(original[start])) start += 1;
  while (originalEnd > start && correctedEnd > start
    && original[originalEnd - 1] === corrected[correctedEnd - 1] && /\s/u.test(original[originalEnd - 1])) {
    originalEnd -= 1;
    correctedEnd -= 1;
  }
  const parts: WordPart[] = [
    { kind: "same", text: original.slice(0, start) },
    { kind: "removed", text: original.slice(start, originalEnd) },
    { kind: "inserted", text: corrected.slice(start, correctedEnd) },
    { kind: "same", text: original.slice(originalEnd) },
  ];
  return parts.filter((part) => part.text);
}

// A space run is one token for word alignment. Within a changed run, show
// only the characters that changed.
function refineWhitespace(parts: WordPart[]): WordPart[] {
  const refined: WordPart[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const first = parts[index];
    const next = parts[index + 1];
    if (first.kind !== "removed" || next?.kind !== "inserted"
      || !/^\s+$/u.test(first.text) || !/^\s+$/u.test(next.text)) {
      refined.push(first);
      continue;
    }
    refined.push(...diffPhraseWhitespace(first.text, next.text));
    index += 1;
  }
  return refined;
}

// Neighboring word replacements read as two phrases. Both sides retain the
// actual spaces between them. Any visual space between alternatives belongs
// to the renderer, so each side of the diff still reconstructs its input.
function joinAdjacentChanges(parts: WordPart[]): WordPart[] {
  const result: WordPart[] = [];
  let start = 0;
  while (start < parts.length) {
    if (parts[start].kind === "same") {
      result.push(parts[start]);
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < parts.length) {
      const part = parts[end];
      if (part.kind === "same" && (!/^ +$/u.test(part.text) || parts[end + 1]?.kind === "same" || end + 1 === parts.length)) break;
      end += 1;
    }
    const run = parts.slice(start, end);
    if (run.some((part) => part.kind === "removed" && containsWordCharacter(part.text))
      && run.some((part) => part.kind === "inserted" && containsWordCharacter(part.text))
      && !run.some((part) => part.kind !== "same" && /^\s+$/u.test(part.text))) {
      result.push(
        { kind: "removed", text: run.filter((part) => part.kind !== "inserted").map((part) => part.text).join("") },
        { kind: "inserted", text: run.filter((part) => part.kind !== "removed").map((part) => part.text).join("") },
      );
    } else {
      result.push(...run);
    }
    start = end;
  }
  return result;
}
