// How a changed sentence is shown, for every surface: the card, the window and
// its list, the extension and the web editor. One sentence: what goes is
// struck, what comes is bold, the rest is ordinary text. Only words live here;
// each surface draws the pieces with its own elements.

import { changedWordsNeedSeparator, diffPhraseWhitespace, type WordPart } from "./sentence-groups";

/** With less than this share of the old words left, marks inside one sentence
 * would strike almost everything: the old and the new sentence stand apart. */
export const KEEP_SHARE = 0.4;

export type SentenceChange = {
  /** The old sentence above, the new one under it. */
  whole: boolean;
  parts: WordPart[];
};

type WordRun = { same: number } | { removed: number; inserted: number };

/** Word diff of an AI rewrite of several words: unchanged words stay plain
 * and each run of changed words becomes one struck phrase followed by one
 * bold phrase, preserving the spaces in both versions. Words are matched
 * from the end, so a repeated word ("the") keeps its place next to the words
 * it belongs to, and a single unchanged word between two changes joins them,
 * so the rewrite reads as whole phrases rather than a word-by-word strike. */
export function rewriteParts(original: string, replacement: string): WordPart[] {
  const a = [...original.matchAll(/\S+/gu)].reverse();
  const b = [...replacement.matchAll(/\S+/gu)].reverse();
  const table = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i][0] === b[j][0] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  // Runs in reading order: the walk goes over the reversed words, so each
  // word is put in front of what is already there.
  const runs: WordRun[] = [];
  const front = (kind: WordPart["kind"]) => {
    const first = runs[0];
    if (kind === "same") {
      if (first && "same" in first) first.same += 1;
      else runs.unshift({ same: 1 });
      return;
    }
    const change = first && !("same" in first) ? first : { removed: 0, inserted: 0 };
    if (change !== first) runs.unshift(change);
    change[kind] += 1;
  };
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i][0] === b[j][0]) {
      front("same");
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) {
      front("removed");
      i += 1;
    } else {
      front("inserted");
      j += 1;
    }
  }
  for (let at = 1; at < runs.length - 1; at += 1) {
    const before = runs[at - 1];
    const run = runs[at];
    const after = runs[at + 1];
    if (!("same" in run) || run.same !== 1 || "same" in before || "same" in after) continue;
    runs.splice(at - 1, 3, {
      removed: before.removed + 1 + after.removed,
      inserted: before.inserted + 1 + after.inserted,
    });
    at -= 1;
  }
  const parts: WordPart[] = [];
  const append = (part: WordPart) => {
    const last = parts[parts.length - 1];
    if (last?.kind === part.kind) last.text += part.text;
    else parts.push(part);
  };
  let originalWord = a.length - 1;
  let replacementWord = b.length - 1;
  let originalOffset = 0;
  let replacementOffset = 0;
  for (const run of runs) {
    if (!("same" in run)) {
      originalWord -= run.removed;
      replacementWord -= run.inserted;
      continue;
    }
    for (let count = 0; count < run.same; count += 1) {
      const oldMatch = a[originalWord--];
      const newMatch = b[replacementWord--];
      diffPhraseWhitespace(
        original.slice(originalOffset, oldMatch.index),
        replacement.slice(replacementOffset, newMatch.index),
      ).forEach(append);
      append({ kind: "same", text: oldMatch[0] });
      originalOffset = oldMatch.index + oldMatch[0].length;
      replacementOffset = newMatch.index + newMatch[0].length;
    }
  }
  diffPhraseWhitespace(original.slice(originalOffset), replacement.slice(replacementOffset)).forEach(append);
  return parts;
}

function countWords(text: string): number {
  return text.match(/\S+/gu)?.length ?? 0;
}

/** The change of a rewritten sentence. */
export function sentenceChange(original: string, replacement: string): SentenceChange {
  const parts = rewriteParts(original, replacement);
  const before = countWords(original);
  const kept = parts.reduce((sum, part) => sum + (part.kind === "same" ? countWords(part.text) : 0), 0);
  if (before === 0 || !replacement.trim() || kept / before >= KEEP_SHARE) return { whole: false, parts };
  return { whole: true, parts: [{ kind: "removed", text: original.trim() }, { kind: "inserted", text: replacement.trim() }] };
}

/** `gap` is a space for the eye only. It is not part of the new text, so it is
 * neither copied nor read aloud, and no line is drawn through it. */
export type ChangePiece = { kind: WordPart["kind"] | "gap"; text: string };

export function changePieces(parts: readonly WordPart[]): ChangePiece[] {
  const pieces: ChangePiece[] = [];
  let previous: WordPart | undefined;
  for (const part of parts) {
    if (!part.text) continue;
    if (previous && changedWordsNeedSeparator(previous, part)) pieces.push({ kind: "gap", text: " " });
    if (part.kind === "removed" && part.text.trim()) {
      const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/u.exec(part.text)!;
      if (before) pieces.push({ kind: "gap", text: before });
      pieces.push({ kind: "removed", text: words });
      if (after) pieces.push({ kind: "gap", text: after });
    } else {
      pieces.push({ ...part });
    }
    previous = part;
  }
  return pieces;
}

const SPOKEN_CHANGES = 4;

/** The change in words, for a screen reader: the new sentence first, then what
 * became of the old one. Strikes and colours say nothing there. */
export function spokenChange({ whole, parts }: SentenceChange): string {
  const text = parts.filter((part) => part.kind !== "removed").map((part) => part.text).join("").trim();
  const sentence = /[.!?\u2026]["'\u201d\u2019)]?$/u.test(text) ? text : `${text}.`;
  if (whole) return `${sentence} Instead of: ${parts[0].text}`;
  const quote = (value: string) => `\u201c${value.trim()}\u201d`;
  const changes: string[] = [];
  for (let at = 0; at < parts.length; at += 1) {
    const part = parts[at];
    if (part.kind === "same" || !part.text.trim()) continue;
    const next = parts[at + 1];
    if (part.kind === "removed" && next?.kind === "inserted" && next.text.trim()) {
      changes.push(`${quote(part.text)} becomes ${quote(next.text)}`);
      at += 1;
    } else {
      changes.push(`${quote(part.text)} is ${part.kind === "removed" ? "removed" : "added"}`);
    }
  }
  if (!changes.length) return sentence;
  const rest = changes.length - SPOKEN_CHANGES;
  const said = changes.slice(0, SPOKEN_CHANGES).join(", ");
  return `${sentence} Changes: ${said}${rest > 0 ? ` and ${rest} more` : ""}.`;
}

// A closed row has three lines of about 36 characters. The words before the
// first change and the struck words may take two of them, so the new words
// always follow on screen.
const ROW_LEAD_WORDS = 3;
const ROW_LEAD_CHARS = 24;
const ROW_OLD_CHARS = 72;

/** The change as a closed row of the list shows it: it starts a few words
 * before the first change, and a long struck phrase loses its middle. */
export function rowChange(change: SentenceChange): SentenceChange {
  const first = change.parts.findIndex((part) => part.kind !== "same");
  if (change.whole || first < 0) return change;
  const lead = shortLead(change.parts.slice(0, first).map((part) => part.text).join(""));
  const parts: WordPart[] = change.parts.slice(first).map((part, at) =>
    at === 0 && part.kind === "removed" ? { ...part, text: cutMiddle(part.text, ROW_OLD_CHARS - lead.length) } : part);
  return { whole: false, parts: lead ? [{ kind: "same", text: lead }, ...parts] : parts };
}

function shortLead(text: string): string {
  const words = [...text.matchAll(/\S+/gu)];
  if (words.length <= ROW_LEAD_WORDS + 1 && text.length <= ROW_LEAD_CHARS + 6) return text;
  const last = words.slice(-ROW_LEAD_WORDS).map((word) => text.slice(word.index));
  const tail = last.find((words) => words.length <= ROW_LEAD_CHARS) ?? last[last.length - 1] ?? "";
  return `\u2026 ${tail.length > ROW_LEAD_CHARS ? [...tail].slice(-ROW_LEAD_CHARS).join("") : tail}`;
}

function cutMiddle(text: string, limit: number): string {
  const words = text.trim();
  if (words.length <= limit) return text;
  const head = words.slice(0, Math.floor(limit * 0.6));
  const tail = words.slice(words.length - Math.floor(limit * 0.3));
  // At a word where there is one; a long address has none.
  const start = head.includes(" ") ? head.slice(0, head.lastIndexOf(" ")) : head;
  const end = tail.includes(" ") ? tail.slice(tail.indexOf(" ") + 1) : tail;
  return `${start} \u2026 ${end}${/\s*$/u.exec(text)![0]}`;
}
