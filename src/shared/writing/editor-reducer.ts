// Pure editor state: the text, the suggestions pinned to it, dismissed ideas
// and the undo stack for applied suggestions. No React in here so the rules
// (stale suggestions disappear, ranges follow edits, undo never loses typing)
// can be tested directly.
import { applyRange, canApply, isSentenceRewrite, splitSentences } from "./text";
import type { Suggestion, SuggestionSource } from "@/shared/contracts";
import type { RecheckSentences, SentenceRange } from "./types";
import { respectDictionary } from "./dictionary";
import { moveAssistedRanges, type WritingRange } from "../suggestions/expression-matches";

export type UndoEntry = {
  // Document before the suggestion was applied.
  before: { text: string; suggestions: Suggestion[] };
  // Text right after applying. Undo is only offered while the text still equals this.
  after: string;
  // One suggestion for a single Apply, several for "Fix all safe errors".
  applied: Suggestion[];
};

// Cloud suggestions that vanished without the learner deciding on them (their
// words were edited, overlapped by another fix, or replaced by a newer check).
// `text` is the text they were removed from. A new batch object means new
// removals, so the editor can report each batch exactly once.
export type StaleBatch = { items: Suggestion[]; text: string };

export const NO_STALE: StaleBatch = { items: [], text: "" };

// The sentences a just-applied cloud suggestion changed, as ranges into `text`
// (the text after applying). A new batch object means a new apply, so the
// editor can pass each one on exactly once.
export type AppliedBatch = { ranges: SentenceRange[]; text: string };

export const NO_APPLIED: AppliedBatch = { ranges: [], text: "" };

// Sentences of `text` that overlap or touch the span [start, end].
export function sentenceRangesTouching(text: string, start: number, end: number): SentenceRange[] {
  return splitSentences(text)
    .filter((sentence) => sentence.start <= end && sentence.end >= start)
    .map(({ start: from, end: to }) => ({ start: from, end: to }));
}

// Passes a new applied batch to the hook once and returns the batch to remember
// as reported. Batches without sentences (nothing applied, or a local fix) are skipped.
export function reportApplied(reported: AppliedBatch, current: AppliedBatch, recheck?: RecheckSentences): AppliedBatch {
  if (reported === current) return reported;
  if (current.ranges.length > 0) recheck?.(current.ranges, current.text);
  return current;
}

export type EditorDoc = {
  text: string;
  assisted: WritingRange[];
  suggestions: Suggestion[];
  // Keys of suggestions the learner dismissed; a later check does not bring them back.
  dismissed: string[];
  undo: UndoEntry[];
  stale: StaleBatch;
  applied: AppliedBatch;
};

export type EditorAction =
  | { type: "edit"; text: string; assisted?: WritingRange }
  | { type: "replace"; text: string }
  | { type: "apply"; id: string; replacement?: string; verifiedRewrite?: string }
  // Applies every safe fix (see planSafeFixes) as one step that one undo reverts.
  | { type: "applySafe" }
  | { type: "dismiss"; id: string }
  | { type: "undo" }
  | { type: "receive"; source: SuggestionSource; forText: string; suggestions: Suggestion[] }
  // The learner's own words changed: open fixes that respell them go away.
  | { type: "respectDictionary"; words: readonly string[] }
  | { type: "receiveLearning"; forText: string; suggestions: Suggestion[] }
  // Cloud suggestions for one sentence. The suggestions are already ranges into
  // the current text; `sentenceText` must still sit at [start, end), otherwise the
  // learner changed it while the answer was on its way and the answer is dropped.
  | { type: "receiveSentence"; sentenceText: string; start: number; end: number; suggestions: Suggestion[] };

const MAX_UNDO = 50;

export function createDoc(text = "", suggestions: Suggestion[] = []): EditorDoc {
  return {
    text,
    assisted: [],
    suggestions: sortSuggestions(suggestions.filter((s) => canApply(text, s))),
    dismissed: [],
    undo: [],
    stale: NO_STALE,
    applied: NO_APPLIED,
  };
}

export function suggestionKey(s: Pick<Suggestion, "category" | "original" | "replacement">): string {
  return `${s.category}\u0000${s.original}\u0000${s.replacement}`;
}

export function sortSuggestions(list: Suggestion[]): Suggestion[] {
  return [...list].sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
}

// A fix that can be applied without reading it first: a plain error whose edit
// does not touch numbers, names or negation (those need an individual decision).
export function isSafeFix(s: Suggestion): boolean {
  return s.category === "error" && !s.meaningChange;
}

// The fixes "Fix all safe errors" applies, left to right. A fix that overlaps an
// earlier one, or starts where another insertion already sits, is left for the
// learner to decide; so is anything that no longer matches the text.
export function planSafeFixes(text: string, suggestions: Suggestion[]): Suggestion[] {
  const plan: Suggestion[] = [];
  for (const s of sortSuggestions(suggestions)) {
    if (!isSafeFix(s) || !canApply(text, s)) continue;
    const last = plan[plan.length - 1];
    if (last && (s.start < last.end || s.start === last.start)) continue;
    plan.push(s);
  }
  return plan;
}

export function canUndo(doc: EditorDoc): boolean {
  const top = doc.undo[doc.undo.length - 1];
  return top !== undefined && top.after === doc.text;
}

const WORD_CHAR = /[\p{L}\p{N}_'’]/u;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch);
}

// The smallest span of oldText that was replaced to get newText.
function changedSpan(oldText: string, newText: string): { start: number; oldEnd: number; newEnd: number } {
  const max = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < max && oldText[prefix] === newText[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) {
    suffix++;
  }
  return { start: prefix, oldEnd: oldText.length - suffix, newEnd: newText.length - suffix };
}

// Moves suggestions from oldText to newText. A suggestion survives when the
// edit happened entirely before or after it, shifting it as needed. Edits that
// touch it, or that glue a word onto it, drop it. Whatever survives is checked
// with canApply, so a suggestion can never point at the wrong characters.
export function rebaseSuggestions(oldText: string, newText: string, suggestions: Suggestion[]): Suggestion[] {
  if (oldText === newText) return suggestions.filter((s) => canApply(newText, s));
  const { start, oldEnd, newEnd } = changedSpan(oldText, newText);
  const delta = newEnd - oldEnd;
  const result: Suggestion[] = [];
  for (const s of suggestions) {
    let next: Suggestion | null = null;
    if (s.end < start || (s.end === start && !isWordChar(newText[s.end]))) {
      next = s;
    } else if (s.start > oldEnd || (s.start === oldEnd && !isWordChar(newText[s.start + delta - 1]))) {
      next = { ...s, start: s.start + delta, end: s.end + delta };
    }
    if (next && canApply(newText, next)) result.push(next);
  }
  return result;
}

// Moves suggestions after the applied range by exactly what the apply added or
// removed. The applied range is known, so nothing is guessed from a text diff
// (which cannot tell that a neighbour touching the range is still intact).
function shiftAfterApply(applied: Suggestion, next: string, others: Suggestion[]): Suggestion[] {
  const delta = applied.replacement.length - applied.original.length;
  return others
    .map((s) => (s.start >= applied.end ? { ...s, start: s.start + delta, end: s.end + delta } : s))
    .filter((s) => canApply(next, s));
}

// The smallest edit a suggestion makes, so "a" -> "an" and "a orange" -> "an orange" count as the same fix.
export function effectiveEditKey(s: Pick<Suggestion, "start" | "end" | "original" | "replacement">): string {
  const max = Math.min(s.original.length, s.replacement.length);
  let prefix = 0;
  while (prefix < max && s.original[prefix] === s.replacement[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    s.original[s.original.length - 1 - suffix] === s.replacement[s.replacement.length - 1 - suffix]
  ) {
    suffix++;
  }
  return `${s.start + prefix}:${s.end - suffix}:${s.replacement.slice(prefix, s.replacement.length - suffix)}`;
}

// The same fix reported by both sources is shown once, as the local one. Local
// precedence keeps the spelling suggestion available if a later cloud refresh omits it.
function dedupe(all: Suggestion[]): Suggestion[] {
  const seen = new Map<string, Suggestion>();
  for (const s of all) {
    const key = effectiveEditKey(s);
    const existing = seen.get(key);
    if (!existing || (existing.source === "ai" && s.source === "local")) seen.set(key, s);
  }
  return sortSuggestions([...seen.values()]);
}

// The website's separate Learning call owns its offers; a word that came with
// the check carries `word` and is replaced by the next answer like any fix.
const fromLearningCall = (s: Suggestion) => s.origin === "learning" && !s.word;

function mergeBySource(doc: EditorDoc, source: SuggestionSource, incoming: Suggestion[]): Suggestion[] {
  const dismissed = new Set(doc.dismissed);
  const fresh = incoming.filter((s) => s.source === source && !dismissed.has(suggestionKey(s)) && canApply(doc.text, s));
  const kept = doc.suggestions.filter((s) => s.source !== source || fromLearningCall(s));
  return dedupe([...kept, ...fresh]);
}

// Replaces the cloud suggestions inside one sentence and leaves everything else,
// in other sentences and from the local checker, exactly as it was.
function mergeInSentence(doc: EditorDoc, range: SentenceRange, incoming: Suggestion[]): Suggestion[] {
  const dismissed = new Set(doc.dismissed);
  const fresh = incoming.filter(
    (s) =>
      s.source === "ai" &&
      s.start >= range.start &&
      s.end <= range.end &&
      !dismissed.has(suggestionKey(s)) &&
      canApply(doc.text, s),
  );
  const kept = doc.suggestions.filter((s) => !(s.source === "ai" && !fromLearningCall(s) && s.start < range.end && s.end > range.start));
  return dedupe([...kept, ...fresh]);
}

export function editorReducer(doc: EditorDoc, action: EditorAction): EditorDoc {
  const next = step(doc, action);
  if (next === doc) return doc;
  // Replacing the document is an intentional reset, not an edit that makes its
  // previous cloud suggestions stale or rebases them onto unrelated text.
  if (action.type === "replace") return next;
  // Adding a word to the dictionary is the learner's choice, not a stale check.
  if (action.type === "respectDictionary") return { ...next, stale: NO_STALE, applied: NO_APPLIED };
  // Apply and dismiss are decisions of their own; everything else that
  // disappears from a cloud check is reported as stale.
  const decided = new Set<string>(
    action.type === "apply" || action.type === "dismiss"
      ? [action.id]
      : action.type === "applySafe"
        ? planSafeFixes(doc.text, doc.suggestions).map((s) => s.id)
        : [],
  );
  const kept = new Set(next.suggestions.map((s) => s.id));
  const gone = doc.suggestions.filter((s) => s.source === "ai" && !decided.has(s.id) && !kept.has(s.id));
  return {
    ...next,
    stale: gone.length > 0 ? { items: gone, text: doc.text } : NO_STALE,
    // Only an apply that changed the text produces a batch; every other action clears it.
    applied: (action.type === "apply" || action.type === "applySafe") && next.text !== doc.text ? next.applied : NO_APPLIED,
  };
}

function step(doc: EditorDoc, action: EditorAction): EditorDoc {
  switch (action.type) {
    case "replace":
      return { ...createDoc(action.text), assisted: action.text ? [{ start: 0, end: action.text.length }] : [] };

    case "edit": {
      if (action.text === doc.text) return doc;
      const assisted = moveAssistedRanges(doc.text, action.text, doc.assisted);
      return {
        ...doc,
        text: action.text,
        assisted: action.assisted && action.assisted.end > action.assisted.start ? [...assisted, action.assisted] : assisted,
        suggestions: rebaseSuggestions(doc.text, action.text, doc.suggestions),
        // Typing is undone with the textarea's own undo; ours only covers untouched text.
        undo: [],
      };
    }

    case "apply": {
      const found = doc.suggestions.find((s) => s.id === action.id);
      if (!found) return doc;
      if (action.replacement !== undefined
        && (found.source !== "local" || !found.candidates?.includes(action.replacement))) return doc;
      const split = () => splitSentences(doc.text);
      const rewrite = found.category === "style" && split().some((sentence) => isSentenceRewrite(found, sentence));
      if (action.verifiedRewrite !== undefined && !rewrite) return doc;
      const replacement = action.verifiedRewrite ?? action.replacement;
      const target = replacement === undefined ? found : { ...found, replacement };
      const next = applyRange(doc.text, target);
      if (next === null) {
        return { ...doc, suggestions: doc.suggestions.filter((s) => s.id !== action.id) };
      }
      // Anything overlapping the replaced words describes text that no longer exists.
      const others = doc.suggestions.filter((s) => {
        if (s.id === target.id) return false;
        if (rewrite && s.category === "error" && s.start === s.end
          && (s.start === target.start || s.start === target.end)) return false;
        return s.end <= target.start || s.start >= target.end;
      });
      const suggestions = shiftAfterApply(target, next, others);
      if (target.category === "error") {
        const covering = doc.suggestions.filter((candidate) =>
          candidate.category === "style" && candidate.start <= target.start && candidate.end >= target.end);
        const previous = covering.length ? split() : [];
        const updatedSentences = covering.length ? splitSentences(next) : [];
        for (const candidate of covering) {
          if (!previous.some((sentence) => isSentenceRewrite(candidate, sentence))) continue;
          const end = candidate.end + target.replacement.length - target.original.length;
          const updated = updatedSentences.find((sentence) => sentence.start === candidate.start && sentence.end === end);
          if (!updated) continue;
          const at = suggestions.findIndex((item) => item.id === candidate.id);
          if (at >= 0) suggestions.splice(at, 1);
          if (updated.text !== candidate.replacement) suggestions.push({ ...candidate, end, original: updated.text });
        }
      }
      const entry: UndoEntry = {
        before: { text: doc.text, suggestions: doc.suggestions },
        after: next,
        applied: [target],
      };
      return {
        ...doc,
        text: next,
        assisted: [...moveAssistedRanges(doc.text, next, doc.assisted),
          ...(target.replacement ? [{ start: target.start, end: target.start + target.replacement.length }] : [])],
        suggestions,
        undo: [...doc.undo, entry].slice(-MAX_UNDO),
        applied:
          target.source === "ai"
            ? {
                ranges: sentenceRangesTouching(next, target.start, target.start + target.replacement.length),
                text: next,
              }
            : NO_APPLIED,
      };
    }

    case "applySafe": {
      const plan = planSafeFixes(doc.text, doc.suggestions);
      if (plan.length === 0) return doc;
      // From the right, so the offsets of the fixes still to apply stay valid.
      let next = doc.text;
      let assisted = doc.assisted;
      for (const fix of [...plan].reverse()) {
        const changed = next.slice(0, fix.start) + fix.replacement + next.slice(fix.end);
        assisted = [...moveAssistedRanges(next, changed, assisted),
          ...(fix.replacement ? [{ start: fix.start, end: fix.start + fix.replacement.length }] : [])];
        next = changed;
      }
      const planned = new Set(plan.map((s) => s.id));
      const others = doc.suggestions
        .filter((s) => !planned.has(s.id) && plan.every((fix) => s.end <= fix.start || s.start >= fix.end))
        .map((s) => {
          const shift = plan.reduce((sum, fix) => (fix.end <= s.start ? sum + fix.replacement.length - fix.original.length : sum), 0);
          return shift === 0 ? s : { ...s, start: s.start + shift, end: s.end + shift };
        })
        .filter((s) => canApply(next, s));
      // The cloud fixes' new positions, so their sentences can be checked again.
      const ranges: SentenceRange[] = [];
      let moved = 0;
      for (const fix of plan) {
        const start = fix.start + moved;
        moved += fix.replacement.length - fix.original.length;
        if (fix.source !== "ai") continue;
        for (const range of sentenceRangesTouching(next, start, start + fix.replacement.length)) {
          if (!ranges.some((r) => r.start === range.start && r.end === range.end)) ranges.push(range);
        }
      }
      const entry: UndoEntry = {
        before: { text: doc.text, suggestions: doc.suggestions },
        after: next,
        applied: plan,
      };
      return {
        ...doc,
        text: next,
        assisted,
        suggestions: others,
        undo: [...doc.undo, entry].slice(-MAX_UNDO),
        applied: ranges.length > 0 ? { ranges, text: next } : NO_APPLIED,
      };
    }

    case "respectDictionary": {
      const suggestions = respectDictionary(doc.suggestions, action.words);
      const unchanged = suggestions.length === doc.suggestions.length
        && suggestions.every((item, index) => item === doc.suggestions[index]);
      return unchanged ? doc : { ...doc, suggestions };
    }

    case "dismiss": {
      const target = doc.suggestions.find((s) => s.id === action.id);
      if (!target) return doc;
      const key = suggestionKey(target);
      return {
        ...doc,
        suggestions: doc.suggestions.filter((s) => s.id !== action.id),
        dismissed: doc.dismissed.includes(key) ? doc.dismissed : [...doc.dismissed, key],
      };
    }

    case "undo": {
      const top = doc.undo[doc.undo.length - 1];
      if (!top || top.after !== doc.text) return doc;
      const dismissed = new Set(doc.dismissed);
      const restored = top.before.suggestions.filter((s) => !dismissed.has(suggestionKey(s)));
      const knownIds = new Set(restored.map((s) => s.id));
      // Results that arrived after the edit are kept if they still make sense.
      const arrivedLater = rebaseSuggestions(doc.text, top.before.text, doc.suggestions).filter(
        (s) => !knownIds.has(s.id),
      );
      return {
        ...doc,
        text: top.before.text,
        assisted: moveAssistedRanges(doc.text, top.before.text, doc.assisted),
        suggestions: sortSuggestions([...restored, ...arrivedLater].filter((s) => canApply(top.before.text, s))),
        undo: doc.undo.slice(0, -1),
      };
    }

    case "receive": {
      // The checker may answer for an older version of the text.
      const incoming = rebaseSuggestions(action.forText, doc.text, action.suggestions);
      return { ...doc, suggestions: mergeBySource(doc, action.source, incoming) };
    }

    case "receiveLearning": {
      if (doc.text !== action.forText) return doc;
      const incoming = action.suggestions.filter((s) => s.origin === "learning" && canApply(doc.text, s) && !doc.dismissed.includes(suggestionKey(s)));
      return { ...doc, suggestions: dedupe([...doc.suggestions.filter((s) => s.origin !== "learning"), ...incoming]) };
    }

    case "receiveSentence": {
      const { start, end, sentenceText } = action;
      if (doc.text.slice(start, end) !== sentenceText) return doc;
      return { ...doc, suggestions: mergeInSentence(doc, { start, end }, action.suggestions) };
    }
  }
}
