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
export function diffSentenceWords(original: string, corrected: string): WordPart[] {
  const a = original.split(/(\s+)/u);
  const b = corrected.split(/(\s+)/u);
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
  return joinAdjacentChanges(parts);
}

// Adjacent word changes read as one phrase: runs of removed/inserted parts
// separated only by whitespace collapse into a single removed phrase and a
// single inserted phrase with one space between the words, and one space
// between the phrases. Without this the shared space sticks to the next
// unchanged word and the fix reads as one glued word ("gowent").
function joinAdjacentChanges(parts: WordPart[]): WordPart[] {
  const out: WordPart[] = [];
  const isBlank = (part: WordPart) => part.kind === "same" && /^\s*$/u.test(part.text);
  const wordsOf = (text: string) => text.split(/\s+/u).filter(Boolean);
  let cursor = 0;
  const flush = (removed: string[], inserted: string[]) => {
    if (!removed.length && !inserted.length) return;
    if (removed.length) out.push({ text: removed.join(" "), kind: "removed" });
    if (removed.length && inserted.length) out.push({ text: " ", kind: "same" });
    if (inserted.length) out.push({ text: inserted.join(" "), kind: "inserted" });
  };
  while (cursor < parts.length) {
    const part = parts[cursor];
    if (part.kind === "same" && !isBlank(part)) {
      out.push(part);
      cursor += 1;
      continue;
    }
    if (part.kind !== "removed" && part.kind !== "inserted" && !isBlank(part)) {
      out.push(part);
      cursor += 1;
      continue;
    }
    const removed: string[] = [];
    const inserted: string[] = [];
    let changed = false;
    while (cursor < parts.length) {
      const current = parts[cursor];
      if (current.kind === "removed") { removed.push(...wordsOf(current.text)); changed = true; cursor += 1; }
      else if (current.kind === "inserted") { inserted.push(...wordsOf(current.text)); changed = true; cursor += 1; }
      else if (isBlank(current)) { cursor += 1; }
      else break;
    }
    if (!changed) {
      if (isBlank(part)) out.push({ text: " ", kind: "same" });
      else out.push(part);
      continue;
    }
    flush(removed, inserted);
  }
  return out;
}
