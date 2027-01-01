// Shared check core for the browser extension and the Mac app's webview.
//
// Decides which sentences go to the cloud proofreader and when, keeps every
// sentence's answer in a sentence-local cache, merges local and model fixes,
// bundles model rewrites per sentence, builds the rows a checks panel lists and
// computes Fix all. The surfaces only capture text, draw rows and send requests.
// Ranges are UTF-16 indices into the text the editor holds (normalizeText output).
// No React and no DOM in here.
//
// Runtime imports are relative on purpose: the desktop Vite build has no "@/"
// alias. Type-only imports are erased and may use it.
import type { Suggestion } from "../contracts";
import { canApply, isSentenceRewrite, plainSpaces, splitSentences, type Sentence } from "./text";
import { checkLanguagesFromRevision, DEFAULT_CHECK_LANGUAGES, normalizeCheckLanguages } from "./check-languages";
import { checkedText, leftOutLanguages, mayChange } from "./checked-text";
import { keepsSecretsFromRevision, sentencesWithSecrets } from "./secrets";
import { LargeTextHold, type TextChange } from "./large-text";
import { respectDictionary } from "./dictionary";
import { effectiveEditKey, sortSuggestions } from "./editor-reducer";
import { correctedText, diffSentenceWords, sameWordsIgnoringPunctuation, whitespaceActionLabel, type WordPart } from "../suggestions/sentence-groups";
import type { SentenceRange } from "./types";
import { uncheckedNote } from "./unchecked-note";
import { suggestionKind, type SuggestionKind } from "../suggestions/kinds";

/** The host waits this long after the last edit before it calls take(). The
 * pauses are chosen by replaying typed texts: tests/check-pause-replay.test.ts
 * counts the requests they cost. */
export const CHECK_PAUSE_MS = 400;
/**
 * An unfinished sentence under the caret waits for this longer pause; finished
 * sentences and sentences the caret left go out at `CHECK_PAUSE_MS`, or at once
 * when the person already writes the next one (see `mayLeaveNow`).
 */
export const UNFINISHED_PAUSE_MS = 2000;
/** Paid checks one surface may have on their way at once. The server refuses a
 * third check on one provider connection (see claimReservation). */
export const MAX_CHECKS_IN_FLIGHT = 2;
/** Sentences shorter than this are never sent to the model; local checks still run. */
export const MIN_MODEL_WORDS = 3;

// A load can outlive a field. Wait in short requests so the browser service
// worker stays reachable, and consult the current field before asking again.
export const WRITING_MODEL_WARM_TTL_MS = 5_000;
const WRITING_MODEL_WARM_ATTEMPTS = 28;

export async function waitForWritingModel(
  isLoading: () => Promise<boolean>, isCurrent: () => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < WRITING_MODEL_WARM_ATTEMPTS && isCurrent(); attempt++) {
    if (!await isLoading()) return;
  }
}

// The ending of a sentence as the conservative segmenter in text.ts sees it:
// terminal punctuation with optional closing quotes or brackets after it.
const TERMINAL_PUNCTUATION = /[.!?]+["')\]]*$/u;

/**
 * Whether a sentence may join the model dispatch at this pause. `position.text`
 * is the sentence as `splitSentences` returned it, `caret` is the caret offset
 * (null outside the field), `idleMs` is the time since the last edit and `text`
 * is the whole text. A caret behind the spaces after an unfinished sentence has
 * not left it: the next word of that sentence goes there.
 */
export function sentenceReady(position: Sentence, caret: number | null, idleMs: number, text = ""): boolean {
  if (wordTokens(position.text).length < MIN_MODEL_WORDS) return false;
  if (caret === null || caret < position.start) return true;
  if (caret > position.end && !/^[^\S\r\n]+$/u.test(text.slice(position.end, caret))) return true;
  if (TERMINAL_PUNCTUATION.test(position.text)) return true;
  return idleMs >= UNFINISHED_PAUSE_MS;
}

/** Whether the caret is in another sentence. Behind the spaces after this one
 * it is not there yet. False when the caret is unknown. */
export function sentenceLeft(position: Sentence, caret: number | null, text: string): boolean {
  if (caret === null) return false;
  return caret < position.start || caret > position.end && /\S/u.test(text.slice(position.end, caret));
}

/** Whether the person is inside the next sentence, so finished ones leave
 * without a pause. A sentence that ended just now waits for the short pause
 * instead, and the ones before it share its request. */
export function writesOn(positions: readonly Sentence[], caret: number | null, text: string): boolean {
  if (caret === null) return false;
  let left = false;
  for (const position of positions) {
    if (sentenceLeft(position, caret, text)) left = true;
    else if (sentenceReady(position, caret, 0, text)) return false;
  }
  return left;
}

/** Which sentences of `text` may leave `idleMs` after the last edit. */
export function mayLeaveNow(text: string, caret: number | null, idleMs: number): (position: Sentence) => boolean {
  if (idleMs < CHECK_PAUSE_MS && !writesOn(splitSentences(text), caret, text)) return () => false;
  return (position) => sentenceReady(position, caret, idleMs, text);
}

/** How long the first check waits after an edit that left `text` and `caret`. */
export function firstPause(text: string, caret: number | null): number {
  return writesOn(splitSentences(text), caret, text) ? 0 : CHECK_PAUSE_MS;
}

/** The next longer pause that lets one of `waiting` leave, or null. */
export function nextPause(
  text: string, caret: number | null, idleMs: number, waiting: readonly SentenceRange[],
): number | null {
  if (waiting.length === 0) return null;
  const starts = new Set(waiting.map(({ start }) => start));
  const positions = splitSentences(text).filter(({ start }) => starts.has(start));
  const now = mayLeaveNow(text, caret, idleMs);
  for (const pause of [CHECK_PAUSE_MS, UNFINISHED_PAUSE_MS]) {
    if (idleMs >= pause) continue;
    const later = mayLeaveNow(text, caret, pause);
    if (positions.some((position) => later(position) && !now(position))) return pause;
  }
  return null;
}

// Same limits as MAX_CHECK_SENTENCES and MAX_TEXT_LENGTH in
// src/shared/contracts.ts. Kept here because contracts imports through "@/";
// tests/shared-check-pipeline.test.ts pins both pairs together.
export const CHECK_BATCH_MAX_SENTENCES = 8;
export const CHECK_BATCH_MAX_TEXT_LENGTH = 6000;
// A cache-only lookup asks about many sentences in one request; keep it within
// the server and Rust request limits.
export const CHECK_MEMORY_MAX_SENTENCES = 256;

// A model change that swaps at most this many words per side, in place, is a
// word correction and keeps its own row. Longer swaps read as a rewrite.
const WORD_REPLACEMENT_MAX_WORDS = 3;

// A sentence without a letter or a digit ("...", "-") is never sent.
const HAS_WORD = /[\p{L}\p{N}]/u;
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’‐‑-][\p{L}\p{M}\p{N}]+)*/gu;
/** One request to the proofreader. `text` is `sentences` joined by single spaces. */
export type CheckBatch = { text: string; sentences: string[] };

/** A model fix in document coordinates. `remoteId` is the id the model gave it. */
export type CheckResult = { suggestion: Suggestion; remoteId: string; textHash?: string };


export type CheckRowTab = "checks" | "ai" | "learning";

/**
 * A suggestion as a row shows it. A sentence row carries its bundle fields too,
 * so an action consumer can apply it from the suggestion alone: its original is
 * the whole sentence, its replacement the corrected sentence, and its start and
 * end cover the sentence. Word rows are the plain suggestion.
 */
export type CheckSuggestion = Suggestion & {
  clarityRewrite?: true;
  sentenceGroup?: boolean;
  memberIds?: string[];
  sentenceStart?: number;
  sentenceEnd?: number;
  sentenceCorrected?: string;
  sentenceParts?: WordPart[];
  contextBefore?: string;
  contextAfter?: string;
};

export type CheckRow = {
  id: string;
  tab: CheckRowTab;
  // True only for a sentence row that bundles model rewrites.
  group: boolean;
  suggestion: CheckSuggestion;
  // The suggestions this row stands for: one id for a word row, the rewrites for a sentence row.
  memberIds: string[];
  sentenceStart: number;
  sentenceEnd: number;
  // The sentence with this row applied, and the parts to draw it with.
  sentenceCorrected: string;
  sentenceParts: WordPart[];
};

// A model fix relative to the start of its sentence.
type CachedFix = { remoteId: string; suggestion: Suggestion };
type SentenceAnswer = { fixes: CachedFix[]; textHash?: string };

const TAB_BY_KIND: Record<SuggestionKind, CheckRowTab> = {
  correction: "checks",
  ai: "ai",
  learning: "learning",
};

/**
 * Tracks which sentences were sent, which answers arrived and which failed.
 * A sentence is identified by its text, whatever kind of space it uses: an
 * unchanged sentence is never sent again, and two copies of one sentence share
 * one answer. Everything `checkedText` leaves alone and, unless the person
 * turned that off, sentences with a key or a card number are never sent.
 */
/** One applied edit in `derive`, in coordinates of the `before` text. */
export type AppliedEdit = { start: number; end: number; replacement: string };

const MAX_DEFERRED_ATTEMPTS = 3;

export class SentenceCheckSession {
  private readonly answers = new Map<string, SentenceAnswer>();
  private readonly inFlight = new Set<string>();
  private readonly reading = new Set<string>();
  // A sentence corrected while the model still reads its original, by the
  // originals. It waits for their answer, which `derive` then moves to it, so
  // the correction costs no request of its own.
  private readonly corrected = new Map<string, readonly string[]>();
  private readonly failed = new Set<string>();
  // Answered from before the last change of the check: shown, and sent once
  // more when a request with room leaves anyway.
  private readonly outdated = new Set<string>();
  // How often a pause ran out and the provider asked to wait again, and when
  // the pause that counts now ends.
  private readonly deferredAttempts = new Map<string, { count: number; until: number }>();
  // Decision keys the user dismissed. Session-wide: a dismissed fix stays
  // hidden in every later result and in answers that arrive late.
  private readonly dismissed = new Set<string>();
  // Batches handed out and not settled yet. Matched by identity: a copy is stale.
  private readonly outstanding = new Map<CheckBatch, { keys: string[]; memoryOnly: boolean }>();
  private languages: readonly string[] = DEFAULT_CHECK_LANGUAGES;
  private keepSecrets = true;
  // One text is asked about many times while it is on screen.
  private lastHeld: { text: string; starts: ReadonlySet<number> } | null = null;

  /** Sessions of one surface can share what waits for the person. */
  constructor(private readonly large = new LargeTextHold()) {}

  /** The text of `field` as it is now. Every surface calls this for every
   * version it sees, before it asks for a batch: a large text that was not
   * typed then waits for `letThrough`. */
  observe(field: string, text: string, change?: TextChange): void {
    this.large.observe(field, text, change, (sentence) => this.busyOrSettled(sentenceKey(sentence)));
  }

  /** Whether something in `text` waits until the person asks for AI. */
  waitsForPerson(text: string, eligible: (sentence: Sentence) => boolean = () => true): boolean {
    const positions = splitSentences(text);
    const open = positions.filter((position) => this.large.holds(position.text)
      && !this.busyOrSettled(sentenceKey(position.text)) && isModelCheckable(position.text) && eligible(position));
    if (open.length === 0) return false;
    const covered = this.covered(text, positions);
    return open.some((position) => covered.has(position.start));
  }

  /** The person asked for AI on `text`, or on the part `wanted` names. */
  letThrough(text: string, wanted: (sentence: Sentence) => boolean = () => true): void {
    this.large.release(splitSentences(text).filter(wanted).map((sentence) => sentence.text));
  }

  /** The languages to check. Answers stay: a language that comes back is not asked again. */
  setLanguages(languages: readonly string[]): void {
    this.languages = normalizeCheckLanguages(languages);
  }

  /** What the settings revision of an answer says about both. A revision that
   * is not known yet keeps keys and card numbers here. */
  applySettings(revision: string | null | undefined): void {
    this.setLanguages(checkLanguagesFromRevision(revision));
    this.keepSecrets = keepsSecretsFromRevision(revision);
  }

  /** Whether a sentence of `text` stays here because it has a key or a card number. */
  holdsBack(text: string): boolean {
    return this.held(text, splitSentences(text)).size > 0;
  }

  /** Whether `text` has a sentence that stays unchecked because of the settings. */
  leavesOut(text: string): boolean {
    return leftOutLanguages(text, this.languages).length > 0 || this.holdsBack(text);
  }

  /** Why a part of `text` was checked by nobody, in words for the person. */
  uncheckedNote(text: string): string | null {
    return uncheckedNote(text, this.languages);
  }

  /** Whether AI could not answer for a sentence of `text`. */
  hasFailed(text: string): boolean {
    const positions = splitSentences(text);
    if (this.failed.size === 0 || !positions.some(({ text: sentence }) => this.failed.has(sentenceKey(sentence)))) return false;
    const covered = this.covered(text, positions);
    return positions.some(({ text: sentence, start }) => covered.has(start) && this.failed.has(sentenceKey(sentence)));
  }

  /** Whether AI left "all" or "some" of `text` unread because a line has too
   * few words, or null when it read every line it may see. */
  tooShort(text: string): "all" | "some" | null {
    const positions = splitSentences(text);
    const covered = this.covered(text, positions);
    const seen = positions.filter(({ text: sentence, start }) => covered.has(start) && isCheckable(sentence));
    const short = seen.filter(({ text: sentence }) => !isModelCheckable(sentence) && !this.answers.has(sentenceKey(sentence)));
    if (short.length === 0) return null;
    return short.length === seen.length ? "all" : "some";
  }

  /** Start offsets of the sentences AI may see: prose in a chosen language
   * without a key or a card number. The whole text is searched, because a key
   * block can run across several sentences. */
  private covered(text: string, positions: readonly Sentence[]): Set<number> {
    const starts = new Set(checkedText(text, this.languages).starts);
    for (const start of this.held(text, positions)) starts.delete(start);
    return starts;
  }

  private held(text: string, positions: readonly Sentence[]): ReadonlySet<number> {
    if (!this.keepSecrets) return new Set();
    if (this.lastHeld?.text !== text) this.lastHeld = { text, starts: sentencesWithSecrets(text, positions) };
    return this.lastHeld.starts;
  }

  /** Reserves the next batch of unchecked sentences, or returns null when none is left.
   * When `isAllowed` is given, sentences it rejects are skipped: they are
   * neither picked nor marked, so a later authorization can still take them.
   * The predicate also receives the sentence's index among the identical
   * sentences of the text, so an approval of one twin never releases the
   * other. The Mac webview passes it at a positive text epoch, where only
   * exact occurrences a fresh action authorized may go out. */
  take(text: string, isAllowed?: (sentence: string, occurrence: number, position: Sentence) => boolean): CheckBatch | null {
    return this.reserve(text, false, isAllowed);
  }

  /**
   * Reserves one cache-only lookup: sentences with no answer, no failure and
   * no lookup already in flight. It does not apply the model minimum or the
   * unfinished-sentence pause, because the engine answers from memory and
   * never calls a model. The occurrence predicate is the same one `take`
   * uses. The batch fits one request: at most `CHECK_MEMORY_MAX_SENTENCES`
   * sentences and `CHECK_BATCH_MAX_TEXT_LENGTH` UTF-16 units.
   */
  takeMemory(text: string, isAllowed?: (sentence: string, occurrence: number, position: Sentence) => boolean): CheckBatch | null {
    return this.reserve(text, true, isAllowed);
  }

  private reserve(
    text: string,
    memoryOnly: boolean,
    isAllowed?: (sentence: string, occurrence: number, position: Sentence) => boolean,
  ): CheckBatch | null {
    const picked: string[] = [];
    const seen = new Set<string>();
    const occurrences = new Map<string, number>();
    const maximum = memoryOnly ? CHECK_MEMORY_MAX_SENTENCES : CHECK_BATCH_MAX_SENTENCES;
    const checkable = memoryOnly ? isCheckable : isModelCheckable;
    const positions = splitSentences(text);
    const covered = this.covered(text, positions);
    let length = 0;
    for (const position of positions) {
      const { text: sentence } = position;
      const key = sentenceKey(sentence);
      // Count every occurrence, including those the reader cannot send.
      const occurrence = occurrences.get(sentence) ?? 0;
      occurrences.set(sentence, occurrence + 1);
      if (!checkable(sentence) || !covered.has(position.start) || seen.has(key) || this.busyOrSettled(key)) continue;
      if (!memoryOnly && this.large.holds(sentence)) continue;
      if (memoryOnly && this.reading.has(key)) continue;
      if (isAllowed && !isAllowed(sentence, occurrence, position)) continue;
      if (picked.length >= maximum) break;
      const next = length + (picked.length > 0 ? 1 : 0) + sentence.length;
      if (next > CHECK_BATCH_MAX_TEXT_LENGTH) continue;
      seen.add(key);
      picked.push(sentence);
      length = next;
    }
    if (picked.length === 0) return null;
    if (!memoryOnly && this.outdated.size > 0) length = this.addOutdated(positions, covered, picked, length, isAllowed);
    const batch: CheckBatch = { text: picked.join(" "), sentences: picked };
    const keys = picked.map(sentenceKey);
    this.outstanding.set(batch, { keys, memoryOnly });
    const busy = memoryOnly ? this.reading : this.inFlight;
    for (const key of keys) busy.add(key);
    return batch;
  }

  // Fills the rest of a request with outdated sentences of the same text. It
  // never starts a request for them.
  private addOutdated(
    positions: readonly Sentence[],
    covered: ReadonlySet<number>,
    picked: string[],
    length: number,
    isAllowed?: (sentence: string, occurrence: number, position: Sentence) => boolean,
  ): number {
    const seen = new Set(picked.map(sentenceKey));
    const occurrences = new Map<string, number>();
    let total = length;
    for (const position of positions) {
      const { text: sentence } = position;
      const key = sentenceKey(sentence);
      const occurrence = occurrences.get(sentence) ?? 0;
      occurrences.set(sentence, occurrence + 1);
      if (!this.outdated.has(key) || this.inFlight.has(key) || seen.has(key)) continue;
      if (!isModelCheckable(sentence) || !covered.has(position.start) || this.large.holds(sentence)) continue;
      if (isAllowed && !isAllowed(sentence, occurrence, position)) continue;
      if (picked.length >= CHECK_BATCH_MAX_SENTENCES) break;
      if (total + 1 + sentence.length > CHECK_BATCH_MAX_TEXT_LENGTH) continue;
      seen.add(key);
      picked.push(sentence);
      total += 1 + sentence.length;
    }
    return total;
  }

  /**
   * Stores the answer for a batch. Suggestions must be ranges into `batch.text`;
   * each one is kept only when it is valid and lies inside one sentence, and is
   * rebased to that sentence. `unknown` holds zero-based indices of sentences
   * the engine did not know (a cache-only lookup): they leave the in-flight set,
   * no answer is stored for them, and a later text change may send them.
   * `outdated` holds indices whose answer predates the last change of the check.
   * Returns false when the batch is stale.
   */
  complete(
    batch: CheckBatch,
    suggestions: readonly Suggestion[],
    textHash?: string,
    unknown: readonly number[] = [],
    outdated: readonly number[] = [],
  ): boolean {
    const reservation = this.outstanding.get(batch);
    if (!reservation) return false;
    const { keys, memoryOnly } = reservation;
    const unknownIndices = new Set<number>();
    for (const index of unknown) {
      if (Number.isInteger(index) && index >= 0 && index < keys.length) unknownIndices.add(index);
    }
    const joined = batch.text;
    const offsets = sentenceOffsets(keys);
    const fixes: CachedFix[][] = keys.map(() => []);
    for (const suggestion of suggestions) {
      if (suggestion.original === suggestion.replacement) continue;
      // A fix dismissed while this batch was in flight never surfaces.
      if (suggestion.decisionKey && this.dismissed.has(suggestion.decisionKey)) continue;
      if (!isValidSuggestion(joined, suggestion)) continue;
      const index = offsets.findIndex(
        (offset, i) => suggestion.start >= offset && suggestion.end <= offset + keys[i].length,
      );
      if (index === -1 || unknownIndices.has(index)) continue;
      const offset = offsets[index];
      fixes[index].push({
        remoteId: suggestion.id,
        suggestion: { ...suggestion, source: "ai", start: suggestion.start - offset, end: suggestion.end - offset },
      });
    }
    keys.forEach((key, index) => {
      if (memoryOnly) {
        this.reading.delete(key);
        // Typing can progress while the memory read is in flight. A late
        // read cannot replace a newer answer and its action IDs.
        if (this.answers.has(key)) return;
      } else {
        this.inFlight.delete(key);
      }
      // An unknown sentence stays new: no answer, no failure, so a later
      // text change can send it to the model.
      if (unknownIndices.has(index)) return;
      // A sentence with no fix is still an answer: it is not sent again.
      this.answers.set(key, { fixes: fixes[index], textHash });
      this.failed.delete(key);
      this.deferredAttempts.delete(key);
      if (memoryOnly && outdated.includes(index)) this.outdated.add(key);
      else this.outdated.delete(key);
    });
    this.outstanding.delete(batch);
    return true;
  }

  /** The request was never sent, or the provider asked to pause: the sentences are unanswered again. */
  defer(batch: CheckBatch): void {
    this.release(batch, "defer");
  }

  /** The provider asked to wait until `retryAtMs`. An unchanged sentence goes
   * out again at most twice after a promised wait has ended; asking earlier,
   * while the same wait still runs, does not count. False: nothing in the
   * batch is retried any more, and the person has to be told. */
  deferForRetry(batch: CheckBatch, retryAtMs: number, nowMs: number): boolean {
    return this.release(batch, "retry", { retryAtMs, nowMs });
  }

  /** Whether another pause as the answer to this batch would end its automatic retries. */
  isLastAttempt(batch: CheckBatch, nowMs: number): boolean {
    const keys = this.outstanding.get(batch)?.keys ?? [];
    return keys.length > 0 && keys.every((key) => {
      const last = this.deferredAttempts.get(key);
      return last !== undefined && nowMs >= last.until && last.count + 1 >= MAX_DEFERRED_ATTEMPTS;
    });
  }

  /** The request failed: these sentences are not retried until reset() or until their text changes. */
  fail(batch: CheckBatch): void {
    this.release(batch, "fail");
  }

  /** A deliberate retry only releases failed answers. Successful and
   * in-flight sentences are still shared by the whole session. */
  retryFailed(text: string): void {
    for (const sentence of splitSentences(text)) {
      const key = sentenceKey(sentence.text);
      this.failed.delete(key);
      this.deferredAttempts.delete(key);
    }
  }

  /** Drops every answer and every outstanding batch, e.g. after an identity, configuration or security change.
   * By default dismissals go too (a fresh session); pass `{ keepDismissals: true }`
   * when only the answers are stale, e.g. after a settings change. */
  reset(options: { keepDismissals?: boolean } = {}): void {
    this.answers.clear();
    this.inFlight.clear();
    this.reading.clear();
    this.corrected.clear();
    this.failed.clear();
    this.deferredAttempts.clear();
    this.outdated.clear();
    this.outstanding.clear();
    if (options.keepDismissals) return;
    this.dismissed.clear();
    this.large.forget();
  }

  /** Hides the fix with this decision key everywhere in the session, including answers already stored. */
  dismiss(key: string): void {
    if (!key) return;
    this.dismissed.add(key);
    for (const answer of this.answers.values()) {
      answer.fixes = answer.fixes.filter((fix) => fix.suggestion.decisionKey !== key);
    }
  }

  /** Applies dismissal keys learned elsewhere (revision sync). Same effect as dismissing each key. */
  applyDismissed(keys: readonly string[]): void {
    for (const key of keys) this.dismiss(key);
  }

  /**
   * Stores answers for the whole `after` text derived from the answers of
   * `before`, after `appliedEdits` (in `before` coordinates, sorted and
   * non-overlapping) were applied to it. Works for one or several sentences:
   * every `after` sentence that maps back to an answered `before` sentence
   * gets that answer rebased through the edits — fixes that overlap an applied
   * edit are dropped (the applied fix itself), the rest keep their spans
   * shifted, their remoteId, textHash and decisionKey. Sentences already
   * known under their `after` text keep their stored answer untouched, so an
   * undo (derive back with the inverse edits) brings the original answer —
   * and its fix — back with no new check. Sentences with no answered source
   * stay unknown and go out with the next dispatch.
   * Returns false when the edits are invalid, do not produce `after`, or no
   * sentence could be derived or was already known; true otherwise.
   */
  derive(before: string, after: string, appliedEdits: readonly AppliedEdit[]): boolean {
    const edits = validEdits(before, appliedEdits);
    if (!edits || applyEdits(before, edits) !== after) return false;
    const beforeSentences = splitSentences(before);
    const afterSentences = splitSentences(after);
    let derivedAny = false;
    let knownAny = false;
    for (const target of afterSentences) {
      if (!isCheckable(target.text)) continue;
      const targetKey = sentenceKey(target.text);
      if (this.answers.has(targetKey)) {
        knownAny = true;
        continue;
      }
      const fixes: CachedFix[] = [];
      let textHash: string | undefined;
      let sourced = false;
      const unread: string[] = [];
      for (const source of beforeSentences) {
        const sourceKey = sentenceKey(source.text);
        const answer = this.answers.get(sourceKey);
        const originals = answer ? [] : this.originalsInFlight(sourceKey);
        if (!answer && originals.length === 0) continue;
        const span = mappedSentenceSpan(source, edits);
        if (span.end <= target.start || span.start >= target.end) continue;
        unread.push(...originals);
        if (!answer) continue;
        sourced = true;
        textHash ??= answer.textHash;
        for (const fix of answer.fixes) {
          if (fix.suggestion.decisionKey && this.dismissed.has(fix.suggestion.decisionKey)) continue;
          const rebased = rebaseFix(fix, source, target, edits, after);
          if (rebased) fixes.push(rebased);
        }
      }
      if (unread.length > 0 && !this.inFlight.has(targetKey)) {
        this.corrected.set(targetKey, unread);
        continue;
      }
      if (!sourced) continue;
      this.corrected.delete(targetKey);
      this.answers.set(targetKey, { fixes, textHash });
      this.failed.delete(targetKey);
      this.inFlight.delete(targetKey);
      this.reading.delete(targetKey);
      derivedAny = true;
      knownAny = true;
    }
    return knownAny || derivedAny;
  }

  /** Counts distinct checkable sentences and the answers already in memory. */
  cacheSummary(text: string): { hits: number; total: number } {
    let hits = 0;
    const seen = new Set<string>();
    const positions = splitSentences(text);
    const covered = this.covered(text, positions);
    for (const { text: sentence, start } of positions) {
      const key = sentenceKey(sentence);
      if (!isCheckable(sentence) || !covered.has(start) || seen.has(key)) continue;
      seen.add(key);
      if (this.answers.has(key)) hits += 1;
    }
    return { hits, total: seen.size };
  }

  /** Model fixes for the sentences of `text` that have an answer, in document coordinates. */
  results(text: string, eligible: (sentence: Sentence) => boolean = () => true): CheckResult[] {
    const results: CheckResult[] = [];
    const occurrences = new Map<string, number>();
    const positions = splitSentences(text);
    const covered = this.covered(text, positions);
    const checked = checkedText(text, this.languages);
    for (const position of positions) {
      const { start } = position;
      const sentence = sentenceKey(position.text);
      if (!isCheckable(sentence) || !covered.has(start)) continue;
      const occurrence = occurrences.get(sentence) ?? 0;
      occurrences.set(sentence, occurrence + 1);
      if (!eligible(position)) continue;
      const answer = this.answers.get(sentence);
      if (!answer) continue;
      for (const fix of answer.fixes) {
        if (fix.suggestion.decisionKey && this.dismissed.has(fix.suggestion.decisionKey)) continue;
        const suggestion: Suggestion = {
          ...fix.suggestion,
          id: occurrenceId(sentence, occurrence, fix.remoteId),
          start: start + fix.suggestion.start,
          end: start + fix.suggestion.end,
          // The same sentence can hold another kind of space here.
          original: position.text.slice(fix.suggestion.start, fix.suggestion.end),
        };
        if (!isValidSuggestion(text, suggestion) || !mayChange(text, checked, suggestion)) continue;
        results.push({ suggestion, remoteId: fix.remoteId, textHash: answer.textHash });
      }
    }
    return results;
  }

  /** Sentence ranges of `text` that still wait for an answer: not sent yet, or
   * in flight. A large text the person has not asked about is not on its way. */
  pending(text: string, eligible: (sentence: Sentence) => boolean = () => true): SentenceRange[] {
    const positions = splitSentences(text);
    const covered = this.covered(text, positions);
    return positions
      .filter((position) => covered.has(position.start) && eligible(position))
      .filter(({ text: sentence }) => isCheckable(sentence) && !this.large.holds(sentence)
        && !this.answers.has(sentenceKey(sentence)) && !this.failed.has(sentenceKey(sentence)))
      .map(({ start, end }) => ({ start, end }));
  }

  private busyOrSettled(key: string): boolean {
    return this.answers.has(key) || this.failed.has(key) || this.originalsInFlight(key).length > 0;
  }

  /** The sentences the model reads now whose answer also serves `key`. */
  private originalsInFlight(key: string): string[] {
    if (this.inFlight.has(key)) return [key];
    return (this.corrected.get(key) ?? []).filter((original) => this.inFlight.has(original));
  }

  private release(batch: CheckBatch, reason: "defer" | "retry" | "fail", wait?: { retryAtMs: number; nowMs: number }): boolean {
    const reservation = this.outstanding.get(batch);
    if (!reservation) return false;
    const { keys, memoryOnly } = reservation;
    const busy = memoryOnly ? this.reading : this.inFlight;
    let canRetry = false;
    for (const key of keys) {
      busy.delete(key);
      let failed = reason === "fail";
      if (wait && !memoryOnly) {
        const last = this.deferredAttempts.get(key);
        const early = last !== undefined && wait.nowMs < last.until;
        const count = (last?.count ?? 0) + 1;
        failed = !early && count >= MAX_DEFERRED_ATTEMPTS;
        if (!failed) {
          if (!early) this.deferredAttempts.set(key, { count, until: wait.retryAtMs });
          canRetry = true;
        }
      }
      // An answer that is already shown is not asked about again after a failure.
      if (failed) {
        this.deferredAttempts.delete(key);
        this.outdated.delete(key);
        if (!memoryOnly && !this.answers.has(key)) this.failed.add(key);
      }
    }
    this.outstanding.delete(batch);
    return canRetry;
  }
}

/** Indices of the sentences of a batch that none of `texts` holds any more. */
export function sentencesGone(batch: CheckBatch, ...texts: readonly string[]): number[] {
  const present = new Set(texts.flatMap((text) => splitSentences(text).map((sentence) => sentenceKey(sentence.text))));
  return batch.sentences.flatMap((sentence, index) => present.has(sentenceKey(sentence)) ? [] : [index]);
}

/**
 * Merges the device's checks with the model's fixes into one list.
 * - A local fix that is the same edit as a model fix is kept (it stays a local,
 *   bulk-safe fix) and the model copy is dropped.
 * - A local fix whose span disagrees with a model fix is dropped: the model wins.
 * - A rewrite follows the corrections of its sentence. It already includes
 *   those corrections. Only words to learn wait until the mistakes are settled.
 * - A correct sentence gets no other words for a part of it: the only advice is
 *   a clearer version of the whole sentence and the learner's own words.
 * - A model fix that only stops the comma of a short remark is dropped.
 * - Unrelated local fixes and spacing pass through unchanged.
 * - Words to learn come after all of that: see `pickWords` and `quietHints`.
 * What advice may say is decided before this, by `AdviceCheck`.
 * A fix `dismissed` names is gone, and so is the model's copy of it. Words of
 * the learner's own `dictionary` are never respelled, by a rule or by the AI.
 */
export function mergeCheckSuggestions(
  text: string,
  allLocals: readonly Suggestion[],
  allModel: readonly Suggestion[],
  dismissed: (suggestion: Suggestion) => boolean = () => false,
  dictionary: readonly string[] = [],
): Suggestion[] {
  allLocals = respectDictionary(allLocals, dictionary);
  allModel = respectDictionary(allModel, dictionary);
  const gone = [...allLocals, ...allModel].filter((s) => dismissed(s));
  const open = (s: Suggestion) => !gone.some((fix) => fix.origin === s.origin && sameEdit(fix, s));
  const locals = gone.length ? allLocals.filter(open) : allLocals;
  const model = gone.length ? allModel.filter(open) : allModel;
  const learning = uniqueById([...locals, ...model].filter((s) => s.origin === "learning" && isValidSuggestion(text, s)));
  const isMistake = (fix: Suggestion) => fix.category === "error";
  const localFixes = firstByEdit(fixesOnly(text, locals)).filter(isMistake);
  const commas = model.some((s) => s.category === "error" && s.original.includes(",")) ? splitSentences(text) : [];
  const allModelFixes = firstByEdit(fixesOnly(text, model)).filter((fix) => !stopsShortRemark(commas, fix));
  const mistakes = [...localFixes, ...allModelFixes.filter(isMistake)];
  // Most texts hold corrections only; splitting a long one again costs time.
  const sentences = learning.length > 0 || !allModelFixes.every(isMistake) ? splitSentences(text) : [];
  const waiting = new Set(sentences.filter((sentence) => mistakes.some((mistake) => touchesWording(mistake, sentence))));
  const modelFixes = allModelFixes.filter(isMistake);
  const rewrites = allModelFixes
    .filter((fix) => sentences.some((sentence) => isSentenceRewrite(fix, sentence)))
    .map((fix) => fix.meaningChange || !mistakes.some((mistake) => mistake.meaningChange && touchesWording(mistake, fix))
      ? fix : { ...fix, meaningChange: true });
  const keptModel = new Set(modelFixes);
  const keptLocal: Suggestion[] = [];
  for (const local of localFixes) {
    if (modelFixes.some((fix) => !sameEdit(local, fix) && spansConflict(local, fix))) continue;
    keptLocal.push(local);
    for (const fix of modelFixes) {
      if (sameEdit(local, fix)) keptModel.delete(fix);
    }
  }
  const fixes = [...keptLocal, ...keptModel];
  if (sentences.length === 0) return sortSuggestions(fixes);
  const words = pickWords(sentences, learning.filter((offer) =>
    ![...waiting].some((sentence) => sentence.start <= offer.start && offer.end <= sentence.end)));
  const rewriteSet = new Set(rewrites);
  return quietHints(sentences, [...fixes, ...rewrites, ...words].sort((a, b) =>
    reviewPosition(a, rewriteSet.has(a)) - reviewPosition(b, rewriteSet.has(b)) || byPosition(a, b)));
}

const wordCount = (text: string): number => text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;

/** Whether a fix only turns the comma beside a remark of one or two words into
 * a stop: "Sounds good. See you at 6." That comma is how people write. Between
 * two longer clauses the same fix is a real correction. */
function stopsShortRemark(sentences: readonly Sentence[], fix: Suggestion): boolean {
  const letters = (value: string) => value.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();
  if (!/,/u.test(fix.original) || !/[.;:—]/u.test(fix.replacement) || /,/u.test(fix.replacement)
    || letters(fix.original) !== letters(fix.replacement)) return false;
  const sentence = sentences.find((part) => part.start <= fix.start && fix.end <= part.end);
  if (!sentence) return false;
  const comma = fix.start - sentence.start + fix.original.indexOf(",");
  return Math.min(wordCount(sentence.text.slice(0, comma)), wordCount(sentence.text.slice(comma))) <= 2;
}

/** At most this many words to learn are offered in one text at a time. */
export const MAX_WORDS_PER_TEXT = 2;
/** Besides corrections, at most this many hints get a line on one screen of
 * text. A screen of a mail or chat field holds about this many sentences. */
export const MAX_HINTS_PER_SCREEN = 3;
export const SCREEN_SENTENCES = 12;

const sentenceAt = (sentences: readonly Sentence[], s: Pick<Suggestion, "start" | "end">) =>
  sentences.findIndex((sentence) => sentence.start <= s.start && s.end <= sentence.end);

// Words to learn, in the order the server gave them (today's words first): one
// per sentence, each word once.
function pickWords(sentences: readonly Sentence[], offers: readonly Suggestion[]): Suggestion[] {
  const picked: Suggestion[] = [];
  const taken = new Set<number>();
  const order = [...offers].sort((a, b) => (a.word?.rank ?? 0) - (b.word?.rank ?? 0) || byPosition(a, b));
  for (const offer of order) {
    if (picked.length >= MAX_WORDS_PER_TEXT) break;
    const sentence = sentenceAt(sentences, offer);
    const word = offer.word?.text ?? offer.replacement.toLowerCase();
    if (taken.has(sentence) || picked.some((other) => (other.word?.text ?? other.replacement.toLowerCase()) === word)) continue;
    taken.add(sentence);
    picked.push(offer);
  }
  return picked;
}

// Keeps a text calm. Corrections always get their line. Of everything else a
// sentence gets one line and a screen of text three; the rest is marked
// `quiet` and waits in the list. A clearer sentence goes before a word.
function quietHints(sentences: readonly Sentence[], shown: readonly Suggestion[]): Suggestion[] {
  const weight = (s: Suggestion) => (s.origin === "learning" ? 1 : 0);
  const loud = new Set<Suggestion>();
  const used: number[] = [];
  const correction = (s: Suggestion) => suggestionKind(s) === "correction";
  const hints = shown.filter((s) => !correction(s)).sort((a, b) => weight(a) - weight(b) || byPosition(a, b));
  for (const hint of hints) {
    const at = sentenceAt(sentences, hint);
    if (used.includes(at)) continue;
    const next = [...used, at].sort((a, b) => a - b);
    const crowded = next.some((from, index) => (next[index + MAX_HINTS_PER_SCREEN] ?? Infinity) < from + SCREEN_SENTENCES);
    if (crowded) continue;
    used.push(at);
    loud.add(hint);
  }
  return shown.map((s) => {
    const rest = { ...s };
    delete rest.quiet;
    return correction(s) || loud.has(s) ? (s.quiet === undefined ? s : rest) : { ...rest, quiet: true };
  });
}

/**
 * The fixes "Fix all" applies: local, plain (no meaning change, not an expression),
 * valid for the text, left to right without overlap. AI fixes and Learning items
 * are never applied in bulk.
 */
export function fixAllCandidates(text: string, suggestions: readonly Suggestion[]): Suggestion[] {
  const eligible = suggestions.filter(
    (s) =>
      s.source === "local"
      && s.origin !== "learning"
      && s.category !== "expression"
      && !s.meaningChange
      && s.original !== s.replacement
      && isValidSuggestion(text, s),
  );
  const plan: Suggestion[] = [];
  for (const suggestion of sortSuggestions(eligible)) {
    const last = plan[plan.length - 1];
    if (last && (suggestion.start < last.end || suggestion.start === last.start)) continue;
    plan.push(suggestion);
  }
  return plan;
}

/**
 * The rows a checks panel lists, in text order. Local fixes and model word
 * corrections are word rows, one per fix, even when several sit in one sentence.
 * A model rewrite (reordered words, two or more words added or removed, or a
 * longer swap) is bundled with the other rewrites of its sentence into one
 * sentence row. Spacing, punctuation and a single added or removed word stay word rows.
 */
export function buildCheckRows(text: string, suggestions: readonly Suggestion[]): CheckRow[] {
  const valid = suggestions.filter((s) => isValidSuggestion(text, s));
  const bundles = pickNonOverlapping(valid.filter(isRewriteFix).sort(byPosition));
  const sentences = splitSentences(text);
  const grouped = new Set<Suggestion>();
  const rows: CheckRow[] = [];

  for (const sentence of sentences) {
    const members = bundles.filter((s) => s.start >= sentence.start && s.end <= sentence.end);
    if (members.length === 0) continue;
    for (const member of members) grouped.add(member);
    rows.push(sentenceRow(sentence, members));
  }
  for (const suggestion of valid) {
    if (!grouped.has(suggestion)) rows.push(wordRow(text, sentences, suggestion));
  }
  return rows.sort((a, b) => {
    const x = a.suggestion;
    const y = b.suggestion;
    return reviewPosition(x, x.clarityRewrite === true) - reviewPosition(y, y.clarityRewrite === true)
      || byPosition(x, y);
  });
}

// At a shared sentence boundary: finish its punctuation, show its rewrite,
// then move on to the next sentence.
function reviewPosition(fix: Suggestion, rewrite: boolean): number {
  if (rewrite) return fix.end - 0.25;
  return fix.start === fix.end ? fix.start - 0.5 : fix.start;
}

// What makes two sentences the same one: their text, with any kind of space
// written as a plain one.
function sentenceKey(sentence: string): string {
  return plainSpaces(sentence);
}

function isCheckable(sentence: string): boolean {
  return HAS_WORD.test(sentence) && sentence.length <= CHECK_BATCH_MAX_TEXT_LENGTH;
}

// A model check also needs enough words; cache-only lookups do not.
function isModelCheckable(sentence: string): boolean {
  return isCheckable(sentence) && wordTokens(sentence).length >= MIN_MODEL_WORDS;
}

function sentenceOffsets(sentences: readonly string[]): number[] {
  const offsets: number[] = [];
  let at = 0;
  for (const sentence of sentences) {
    offsets.push(at);
    at += sentence.length + 1;
  }
  return offsets;
}

function isCodeUnitBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

// The original must be exactly the text at the range, and the range must not
// split a surrogate pair.
function isValidSuggestion(text: string, s: Suggestion): boolean {
  return Number.isInteger(s.start)
    && Number.isInteger(s.end)
    && s.start >= 0
    && s.start <= s.end
    && canApply(text, s)
    && isCodeUnitBoundary(text, s.start)
    && isCodeUnitBoundary(text, s.end);
}

function sameEdit(a: Suggestion, b: Suggestion): boolean {
  return effectiveEditKey(a) === effectiveEditKey(b);
}

// Two spans conflict when applying both would touch the same characters. An
// insertion (empty span) conflicts with a span that contains its position, or
// with another insertion at the same position.
function spansConflict(a: Pick<Suggestion, "start" | "end">, b: Pick<Suggestion, "start" | "end">): boolean {
  const aInsertion = a.start === a.end;
  const bInsertion = b.start === b.end;
  if (aInsertion && bInsertion) return a.start === b.start;
  if (aInsertion) return a.start >= b.start && a.start < b.end;
  if (bInsertion) return b.start >= a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

// A missing period sits right after the last word of its sentence, so for
// wording the end of the range counts as inside.
function touchesWording(mistake: Pick<Suggestion, "start" | "end">, wording: Pick<Suggestion, "start" | "end">): boolean {
  return spansConflict(mistake, wording)
    || (mistake.start === mistake.end && wording.start < mistake.start && mistake.start === wording.end);
}

function fixesOnly(text: string, list: readonly Suggestion[]): Suggestion[] {
  return list.filter(
    (s) => s.origin !== "learning" && s.original !== s.replacement && isValidSuggestion(text, s),
  );
}

function firstByEdit(list: readonly Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  const unique: Suggestion[] = [];
  for (const s of list) {
    const key = effectiveEditKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
  }
  return unique;
}

function uniqueById(list: readonly Suggestion[]): Suggestion[] {
  const seen = new Set<string>();
  return list.filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
}

// Greedy, in the order given: keeps a candidate only when it touches nothing kept before it.
function pickNonOverlapping(candidates: readonly Suggestion[]): Suggestion[] {
  const picked: Suggestion[] = [];
  for (const s of candidates) {
    if (!picked.some((other) => spansConflict(other, s))) picked.push(s);
  }
  return picked;
}

function byPosition(a: Suggestion, b: Suggestion): number {
  return a.start - b.start || a.end - b.end || a.id.localeCompare(b.id);
}

function tabFor(s: Suggestion): CheckRowTab {
  return TAB_BY_KIND[suggestionKind(s)];
}

function wordTokens(text: string): string[] {
  return text.match(WORD) ?? [];
}

function sameTokens(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((token, index) => token === b[index]);
}

// Number of tokens of `a` that `b` contains as well, counting repeats.
function sharedWordCount(a: readonly string[], b: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const token of b) counts.set(token, (counts.get(token) ?? 0) + 1);
  let shared = 0;
  for (const token of a) {
    const left = counts.get(token) ?? 0;
    if (left > 0) {
      counts.set(token, left - 1);
      shared += 1;
    }
  }
  return shared;
}

function longestCommonSubsequence(a: readonly string[], b: readonly string[]): number {
  let previous = new Array<number>(b.length + 1).fill(0);
  for (const token of a) {
    const current = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = token === b[j - 1] ? previous[j - 1] + 1 : Math.max(previous[j], current[j - 1]);
    }
    previous = current;
  }
  return previous[b.length];
}

// A change is a rewrite when shared words move (reordering), when two or more
// distinct words are added or removed (phrasal expansion), or when a longer
// multiword span is swapped. Spacing and punctuation alone, one added or removed
// word (an article, a preposition, a verb) and a short in-place word swap stay
// word-level.
function isRewriteChange(original: string, replacement: string): boolean {
  const before = wordTokens(original);
  const after = wordTokens(replacement);
  if (sameTokens(before, after)) return false;
  const shared = sharedWordCount(before, after);
  if (longestCommonSubsequence(before, after) < shared) return true;
  const changed = before.length + after.length - 2 * shared;
  if (changed <= 1) return false;
  return !(before.length === after.length && before.length <= WORD_REPLACEMENT_MAX_WORDS);
}

function isModelFix(s: Suggestion): boolean {
  return s.source === "ai" && s.origin !== "learning";
}

// AI wording is never bundled: its row says what it is and why, and a
// correction of the same sentence stays a correction.
function isRewriteFix(s: Suggestion): boolean {
  return isModelFix(s) && s.category === "error" && isRewriteChange(s.original, s.replacement);
}

function sentenceRow(sentence: Sentence, members: readonly Suggestion[]): CheckRow {
  const corrected = correctedText(sentence.text, sentence.start, [...members]);
  const parts = diffSentenceWords(sentence.text, corrected);
  const first = members[0];
  const memberIds = members.map((member) => member.id);
  const id = `sentence-${sentence.start}-${sentence.end}`;
  const suggestion: CheckSuggestion = {
    id,
    source: "ai",
    category: members.every((member) => member.category === "error") ? "error" : first.category,
    start: sentence.start,
    end: sentence.end,
    original: sentence.text,
    replacement: corrected,
    reason: first.reason,
    meaningChange: members.some((member) => member.meaningChange),
    meaning: null,
    sentenceGroup: true,
    memberIds,
    sentenceStart: sentence.start,
    sentenceEnd: sentence.end,
    sentenceCorrected: corrected,
    sentenceParts: parts,
  };
  return {
    id,
    tab: tabFor(suggestion),
    group: true,
    suggestion,
    memberIds,
    sentenceStart: sentence.start,
    sentenceEnd: sentence.end,
    sentenceCorrected: corrected,
    sentenceParts: parts,
  };
}

function wordRow(text: string, sentences: readonly Sentence[], s: Suggestion): CheckRow {
  const sentence = sentences.find((c) => c.start <= s.start && s.end <= c.end);
  const sentenceStart = sentence ? sentence.start : s.start;
  const sentenceEnd = sentence ? sentence.end : s.end;
  const before = text.slice(sentenceStart, s.start);
  const after = text.slice(s.end, sentenceEnd);
  const parts: WordPart[] = [
    { kind: "same", text: before },
    { kind: "removed", text: s.original },
    { kind: "inserted", text: s.replacement },
    { kind: "same", text: after },
  ];
  return {
    id: s.id,
    tab: tabFor(s),
    group: false,
    suggestion: sentence && isSentenceRewrite(s, sentence)
      ? { ...s, clarityRewrite: true }
      : checkRowContext(text, s, sentences),
    memberIds: [s.id],
    sentenceStart,
    sentenceEnd,
    sentenceCorrected: before + s.replacement + after,
    sentenceParts: parts.filter((part) => part.text !== ""),
  };
}

/** A short wording, punctuation or spacing edit reads in context. Its
 * actionable span is still the original fragment, including trailing spaces. */
export function checkRowContext(
  text: string,
  suggestion: CheckSuggestion,
  sentences: readonly Sentence[] = splitSentences(text),
): CheckSuggestion {
  if (suggestion.sentenceGroup || suggestion.origin === "learning" || !canApply(text, suggestion)) return suggestion;
  const { start, end, original, replacement } = suggestion;
  const spacing = whitespaceActionLabel(original, replacement);
  const punctuation = original !== replacement && sameWordsIgnoringPunctuation(original, replacement);
  if (!spacing && !punctuation && suggestionKind(suggestion) !== "ai") return suggestion;
  let sentence = sentences.find((part) => part.start <= start && end <= part.end);
  if (!sentence && spacing) {
    sentence = [...sentences].reverse().find((part) => part.end <= start && !text.slice(part.end, start).trim());
  }
  if (!sentence) return suggestion;
  return { ...suggestion, contextBefore: text.slice(sentence.start, start), contextAfter: text.slice(end, sentence.end) };
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

// --- derive helpers ---------------------------------------------------------

function validEdits(before: string, edits: readonly AppliedEdit[]): AppliedEdit[] | null {
  let previousEnd = 0;
  for (const edit of edits) {
    if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end)) return null;
    if (edit.start < previousEnd || edit.end < edit.start || edit.end > before.length) return null;
    if (typeof edit.replacement !== "string") return null;
    if (!isCodeUnitBoundary(before, edit.start) || !isCodeUnitBoundary(before, edit.end)) return null;
    previousEnd = edit.end;
  }
  return [...edits];
}

function applyEdits(before: string, edits: readonly AppliedEdit[]): string {
  let out = "";
  let at = 0;
  for (const edit of edits) {
    out += before.slice(at, edit.start) + edit.replacement;
    at = edit.end;
  }
  return out + before.slice(at);
}

export function applyCheckMemoryEdits(before: string, edits: readonly AppliedEdit[]): string | null {
  const validated = validEdits(before, edits);
  return validated ? applyEdits(before, validated) : null;
}

export function rebaseCheckMemoryFix(
  fix: Suggestion, before: string, after: string, edits: readonly AppliedEdit[],
): Suggestion | null {
  const from = { index: 0, start: 0, end: before.length, text: before };
  const to = { index: 0, start: 0, end: after.length, text: after };
  return rebaseFix({ remoteId: fix.id, suggestion: fix }, from, to, edits, after)?.suggestion ?? null;
}

// Maps a `before` offset to its `after` offset. A position strictly inside an
// applied edit has no counterpart (null). `endBias` maps the end of an edit to
// the end of its replacement; the start maps to the start of the replacement.
function mapOffset(position: number, edits: readonly AppliedEdit[], endBias = false): number | null {
  let delta = 0;
  for (const edit of edits) {
    if (position < edit.start) return position + delta;
    if (position === edit.start) {
      if (endBias && edit.start === edit.end) return position + delta + edit.replacement.length;
      return position + delta;
    }
    if (position < edit.end) return null;
    if (position === edit.end) {
      delta += edit.replacement.length - (edit.end - edit.start);
      if (endBias) return position + delta;
      continue;
    }
    delta += edit.replacement.length - (edit.end - edit.start);
  }
  return position + delta;
}

function mappedSentenceSpan(sentence: Sentence, edits: readonly AppliedEdit[]): { start: number; end: number } {
  const start = mapOffset(sentence.start, edits);
  const end = mapOffset(sentence.end, edits, true);
  // A sentence boundary inside an applied edit clamps to that edit's image.
  let clampedStart = start;
  let clampedEnd = end;
  if (clampedStart === null || clampedEnd === null) {
    for (const edit of edits) {
      const imageStart = mapOffset(edit.start, edits);
      const imageEnd = mapOffset(edit.end, edits, true);
      if (imageStart === null || imageEnd === null) continue;
      if (clampedStart === null && sentence.start > edit.start && sentence.start < edit.end) clampedStart = imageStart;
      if (clampedEnd === null && sentence.end > edit.start && sentence.end < edit.end) clampedEnd = imageEnd;
    }
  }
  return { start: clampedStart ?? sentence.start, end: clampedEnd ?? sentence.end };
}

function rebaseFix(
  fix: CachedFix,
  source: Sentence,
  target: Sentence,
  edits: readonly AppliedEdit[],
  after: string,
): CachedFix | null {
  const start = source.start + fix.suggestion.start;
  const end = source.start + fix.suggestion.end;
  const rewrite = isSentenceRewrite({ ...fix.suggestion, start, end }, source);
  // A whole-sentence write settles even an insertion at its boundary. A
  // correction can also replace the entire sentence; keep its separate rewrite.
  const wholeWrite = edits.find((edit) => edit.start === source.start && edit.end === source.end);
  if (wholeWrite && (!rewrite || wholeWrite.replacement === fix.suggestion.replacement)) return null;
  if (rewrite) {
    // Fixes inside the sentence were accepted. The rewrite was made from the
    // fixed sentence, so it still fits as long as that is one sentence.
    const span = mappedSentenceSpan(source, edits);
    if (span.start !== target.start || span.end !== target.end || fix.suggestion.replacement === target.text) return null;
    return {
      remoteId: fix.remoteId,
      suggestion: { ...fix.suggestion, start: 0, end: target.text.length, original: target.text },
    };
  }
  // The fix itself was applied (or its span was touched): it is consumed.
  for (const edit of edits) {
    if (spansConflict({ start, end }, edit)) return null;
  }
  const mappedStart = mapOffset(start, edits);
  const mappedEnd = mapOffset(end, edits, true);
  if (mappedStart === null || mappedEnd === null) return null;
  if (mappedStart < target.start || mappedEnd > target.end) return null;
  const suggestion: Suggestion = {
    ...fix.suggestion,
    start: mappedStart - target.start,
    end: mappedEnd - target.start,
  };
  if (!isValidSuggestion(after.slice(target.start, target.end), suggestion)) return null;
  return { remoteId: fix.remoteId, suggestion };
}

// Same sentence, same occurrence and same model id give the same id, so a
// re-check of an unchanged document keeps the ids of its rows.
function occurrenceId(sentence: string, occurrence: number, remoteId: string): string {
  return `ai-${fnv1a(sentence)}-${sentence.length.toString(36)}-${occurrence}-${remoteId}`;
}
