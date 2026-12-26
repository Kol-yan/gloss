import { intentOccurrenceKey } from "./text-intent";
// Stage 1 of the editor: after a typing pause, only the sentences whose text
// changed are sent to the detector. The detector answers with probabilities;
// nothing here creates a suggestion. A sentence is identified by the SHA-256 of
// its normalized text, so editing one sentence never invalidates the others and
// applying a fix re-checks exactly the sentence that changed.
//
// No React in here: the scheduler and the cache are driven by fake timers in tests.
import { CHECK_LANGUAGES } from "./check-languages";
import { checkedText } from "./checked-text";
import { hashText, normalizeText, splitSentences, type Sentence } from "./text";
import {
  MAX_DETECT_LOCAL_RANGES,
  MAX_DETECT_SENTENCES,
  MAX_DETECT_TOTAL_TEXT_LENGTH,
  type DetectSentenceRequest,
} from "@/shared/contracts";
import type { SentenceRange } from "./types";

// The three questions the detector answers, in the order badges are shown.
export type FlagCategory = "correction" | "clarity" | "word_choice";
export const FLAG_CATEGORIES: readonly FlagCategory[] = ["correction", "clarity", "word_choice"];

export const FLAG_LABEL: Record<FlagCategory, string> = {
  correction: "Correction",
  clarity: "Clarity",
  word_choice: "Word choice",
};

export type DetectScores = Record<FlagCategory, number>;

// A probability at or above this shows a badge.
export const FLAG_THRESHOLD = 0.5;
// A needs_correction probability at or above this may start the generator early.
export const PREFETCH_THRESHOLD = 0.9;
// How long the learner must stop typing before changed sentences are sent.
export const DETECT_PAUSE_MS = 800;
const MAX_CACHE_ENTRIES = 500;

export function flagCategories(scores: DetectScores): FlagCategory[] {
  return FLAG_CATEGORIES.filter((category) => scores[category] >= FLAG_THRESHOLD);
}

// A letter or a digit: text without one ("...", "-") is not a sentence.
const HAS_WORD = /[\p{L}\p{N}]/u;

// The server knows which languages the learner chose; the detector does not.
const ANY_LANGUAGE = CHECK_LANGUAGES.map(({ code }) => code);

// Sentences worth sending: every sentence of prose the server accepts, whatever its length
// and whether or not it has its end punctuation yet. The cache sends a changed
// sentence once per pause, so a finished and an unfinished sentence cost the same.
export function detectableSentences(text: string): Sentence[] {
  const { sentences, starts } = checkedText(text, ANY_LANGUAGE);
  return sentences.filter(
    (sentence) =>
      starts.has(sentence.start) &&
      HAS_WORD.test(sentence.text) &&
      sentence.text.length <= MAX_DETECT_TOTAL_TEXT_LENGTH &&
      splitSentences(sentence.text).length === 1,
  );
}

function overlaps(a: SentenceRange, b: SentenceRange): boolean {
  return a.start < b.end && b.start < a.end;
}

// Local ranges as the server wants them: relative to the sentence, inside it,
// sorted with overlaps merged (the same canonical form the server validates
// against, so equal questions always compare equal here and there).
export function canonicalizeRanges(ranges: SentenceRange[]): SentenceRange[] {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SentenceRange[] = [];
  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push({ start: range.start, end: range.end });
  }
  return merged;
}

export function relativeRanges(sentence: Sentence, absolute: SentenceRange[]): SentenceRange[] {
  const result: SentenceRange[] = [];
  for (const range of absolute) {
    const start = Math.max(range.start, sentence.start) - sentence.start;
    const end = Math.min(range.end, sentence.end) - sentence.start;
    if (end > start) result.push({ start, end });
  }
  return canonicalizeRanges(result).slice(0, MAX_DETECT_LOCAL_RANGES);
}

// The detector's memory and queue key: the sentence hash plus its canonical
// relative local ranges. One sentence asked with different ranges is a
// different question with a different answer, so the hash alone is not enough.
export function occurrenceKey(hash: string, localRanges: SentenceRange[]): string {
  const canonical = canonicalizeRanges(localRanges);
  return `${hash} ${canonical.map((range) => `${range.start}-${range.end}`).join(",")}`;
}

export type DetectBatchItem = DetectSentenceRequest;

// Splits sentences into requests of at most 8 sentences and 6,000 characters,
// with no sentence hash repeated inside one request: the server rejects a
// batch with a repeated hash, so equal texts with different ranges travel in
// later batches. The wire contract is unchanged.
export function makeBatches(items: DetectBatchItem[]): DetectBatchItem[][] {
  const batches: { items: DetectBatchItem[]; hashes: Set<string>; size: number }[] = [];
  for (const item of items) {
    if (item.text.length > MAX_DETECT_TOTAL_TEXT_LENGTH) continue;
    let batch = batches.find((candidate) =>
      candidate.items.length < MAX_DETECT_SENTENCES
      && candidate.size + item.text.length <= MAX_DETECT_TOTAL_TEXT_LENGTH
      && !candidate.hashes.has(item.hash));
    if (!batch) {
      batch = { items: [], hashes: new Set(), size: 0 };
      batches.push(batch);
    }
    batch.items.push(item);
    batch.hashes.add(item.hash);
    batch.size += item.text.length;
  }
  return batches.map(({ items }) => items);
}

export type DetectOutcome =
  | { ok: true; results: { hash: string; scores: DetectScores }[]; checksLeft?: number }
  // "busy": refused before any work (rate limit), so the same sentences may be asked again later.
  // "cancelled": the request was withheld because its text no longer belongs to
  // the current session. Nothing was sent; the detector stops its queue.
  | { ok: false; reason: "quota" | "unavailable" | "busy" | "failed" | "cancelled" };

// One request to the detector. Wired to the API by whoever builds the editor.
export type DetectSentences = (sentences: DetectBatchItem[]) => Promise<DetectOutcome>;

// Ties requests to the learner who wrote the text. The request function reads the
// browser's current session when it runs, so a queue that outlives an account
// switch would send one learner's sentences under the next one. Checked right
// before every request, this refuses them.
export function bindToLearner(
  detect: DetectSentences,
  learnerId: string | null,
  currentLearnerId: () => string | null,
): DetectSentences {
  return async (sentences) => {
    if (learnerId === null || currentLearnerId() !== learnerId) return { ok: false, reason: "cancelled" };
    return detect(sentences);
  };
}

export type DetectInput = {
  // Normalized text, exactly as the editor holds it.
  text: string;
  // Stage 0 suggestions in `text`; the detector is told to leave those spans alone.
  localRanges: SentenceRange[];
  // Sentences overlapping these ranges are skipped: cloud suggestions are still
  // pending there, so the suggestion cards already answer the question.
  holdRanges: SentenceRange[];
};

// The sentences of `text` that the given ranges cover, as sentence texts.
export function sentenceTextsIn(text: string, ranges: SentenceRange[]): string[] {
  return ranges.map((range) => text.slice(range.start, range.end)).filter((sentence) => sentence !== "");
}

// "scanning" is true only while a request is really in flight.
export type DetectorStatus = "idle" | "scanning" | "quota" | "unavailable";

type Entry = { state: "pending" } | { state: "ready"; scores: DetectScores } | { state: "failed" };

export type SentenceFlag = {
  // The occurrence key (hash plus canonical relative ranges): stable while the
  // sentence text and the local ranges overlapping it are unchanged.
  id: string;
  start: number;
  end: number;
  text: string;
  categories: FlagCategory[];
  scores: DetectScores;
};

export type DetectorOptions = {
  // Can be replaced later with setDetect; without one, requests report "unavailable".
  detect?: DetectSentences;
  pauseMs?: number;
  // Replaceable so tests need no WebCrypto.
  hash?: (text: string) => Promise<string>;
  // Privacy allowlist (W3): consulted for every occurrence key before it is
  // queued. Missing or false holds the occurrence: it is sent on a later pass
  // once allowed, never dropped as failed.
  isAllowed?: (occurrenceKey: string, text: string) => boolean;
};

export class SentenceDetector {
  private detect: DetectSentences;
  private readonly pauseMs: number;
  private readonly hash: (text: string) => Promise<string>;
  private isAllowed: ((occurrenceKey: string, text: string) => boolean) | undefined;
  private readonly cache = new Map<string, Entry>();
  private readonly hashes = new Map<string, string>();
  private readonly handled = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again: (() => DetectInput) | null = null;
  // Sentences to check at the next pass even though cloud suggestions are pending in them.
  private readonly forced = new Set<string>();
  // Bumped by every schedule/flush/stop so a running pass notices newer text.
  private generation = 0;
  private status: DetectorStatus = "idle";
  private inFlight = 0;
  // Bumped by forgetCloudResults so answers in flight are discarded.
  private dropCount = 0;
  private version = 0;
  // Set when the browser cannot hash (insecure origin): detection stays off.
  private unsupported = false;

  constructor(options: DetectorOptions) {
    this.detect = options.detect ?? (async () => ({ ok: false, reason: "unavailable" }));
    this.pauseMs = options.pauseMs ?? DETECT_PAUSE_MS;
    this.hash = options.hash ?? hashText;
    this.isAllowed = options.isAllowed;
  }

  // The latest privacy allowlist; the editor re-renders with new callbacks.
  setAllowed(isAllowed: ((occurrenceKey: string, text: string) => boolean) | undefined) {
    this.isAllowed = isAllowed;
  }

  // A forget or a 409 texts_forgotten: synchronously drops every cloud answer
  // and every handled mark, so no badge or request survives it. Draft text and
  // local checks live outside this cache and are untouched.
  forgetCloudResults() {
    this.cache.clear();
    this.hashes.clear();
    this.handled.clear();
    this.forced.clear();
    // An answer already in flight belongs to the dead scope: it only
    // decrements back to zero and never repopulates the cache.
    this.inFlight = 0;
    this.dropCount += 1;
    this.setStatus();
    this.emit();
  }

  // The latest request function; an editor re-renders with new callbacks.
  setDetect(detect: DetectSentences | undefined) {
    this.detect = detect ?? (async () => ({ ok: false, reason: "unavailable" }));
  }

  // ---- store interface for useSyncExternalStore ----

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.version;

  getStatus = (): DetectorStatus => this.status;

  private emit() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  // ---- scheduling ----

  // Restarts the pause. `read` is called when the pause ends, so it sees the
  // latest text and local suggestions rather than what they were at the keystroke.
  schedule(read: () => DetectInput) {
    this.generation += 1;
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run(read);
    }, this.pauseMs);
  }

  // No pause: used right after a fix is applied, when nothing is being typed.
  // `force` lists sentences that are checked even when cloud suggestions are still
  // pending in them: the fix just changed their text, so the old answer is gone.
  flush(read: () => DetectInput, force: readonly string[] = []) {
    for (const sentence of force) this.forced.add(sentence);
    this.generation += 1;
    this.cancel();
    void this.run(read);
  }

  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // The owner is going away (page left, learner changed): nothing more is sent.
  // A request already on its way cannot be recalled, but no queued batch follows it
  // and no later pass starts. Safe to call and then use again.
  stop() {
    this.generation += 1;
    this.cancel();
    this.again = null;
    this.forced.clear();
  }

  private async run(read: () => DetectInput) {
    if (this.running) {
      this.again = read;
      return;
    }
    this.running = true;
    try {
      let next: (() => DetectInput) | null = read;
      while (next) {
        this.again = null;
        await this.pass(next());
        next = this.again;
      }
    } finally {
      this.running = false;
    }
  }

  private async pass(input: DetectInput) {
    if (this.unsupported || this.blocked()) return;
    const started = this.generation;
    const forced = new Set(this.forced);
    this.forced.clear();

    const candidates = detectableSentences(input.text).filter(
      (sentence) => forced.has(sentence.text) || !input.holdRanges.some((range) => overlaps(range, sentence)),
    );
    const items: DetectBatchItem[] = [];
    const keys = new Map<DetectBatchItem, string>();
    const queued = new Set<string>();
    for (const sentence of candidates) {
      let hash: string;
      try {
        hash = await this.hashOf(sentence.text);
      } catch {
        this.unsupported = true;
        return;
      }
      // Changed occurrences only: the same text with the same ranges is asked
      // once, while the same text with different ranges is its own question.
      const localRanges = relativeRanges(sentence, input.localRanges);
      const key = occurrenceKey(hash, localRanges);
      // Held by the privacy gate: not queued, not failed, retried on a later pass.
      const intent = intentOccurrenceKey(hash, sentence.start, sentence.end);
      if (this.isAllowed && !this.isAllowed(intent, input.text)) continue;
      if (this.cache.has(key) || queued.has(key)) continue;
      queued.add(key);
      const item: DetectBatchItem = { hash, text: sentence.text, ...(localRanges.length > 0 ? { localRanges } : {}) };
      items.push(item);
      keys.set(item, key);
    }

    for (const batch of makeBatches(items)) {
      // The learner kept typing: the next pause sends whatever is still unknown.
      if (this.generation !== started) return;
      await this.send(batch, keys);
      if (this.blocked()) return;
    }
  }

  private async send(batch: DetectBatchItem[], keys: Map<DetectBatchItem, string>) {
    for (const item of batch) {
      const key = keys.get(item) ?? item.hash;
      this.cache.set(key, { state: "pending" });
    }
    this.inFlight += 1;
    // A forget that lands while the request is away drops the cache first;
    // the answer must not repopulate it afterwards.
    const dropCount = this.dropCount;
    this.setStatus();

    let outcome: DetectOutcome;
    try {
      outcome = await this.detect(batch);
    } catch {
      outcome = { ok: false, reason: "failed" };
    }
    this.inFlight = Math.max(0, this.inFlight - 1);

    // A forget landed while the request was away: the answer belongs to a
    // dead scope and must not repopulate the cache.
    if (this.dropCount !== dropCount) {
      this.setStatus();
      return;
    }

    if (outcome.ok) {
      // Hashes are unique inside a batch, so each answer finds its question;
      // the score is remembered under that question's occurrence key.
      const answered = new Map(outcome.results.map((result) => [result.hash, result.scores]));
      for (const item of batch) {
        const key = keys.get(item) ?? item.hash;
        const scores = answered.get(item.hash);
        this.cache.set(key, scores ? { state: "ready", scores } : { state: "failed" });
      }
      this.trim();
    } else if (outcome.reason === "failed") {
      // A paid call may have happened; it is not repeated for the same occurrence.
      for (const item of batch) this.cache.set(keys.get(item) ?? item.hash, { state: "failed" });
    } else if (outcome.reason === "busy") {
      for (const item of batch) this.cache.delete(keys.get(item) ?? item.hash);
    } else if (outcome.reason === "cancelled") {
      for (const item of batch) this.cache.delete(keys.get(item) ?? item.hash);
      this.stop();
    } else {
      for (const item of batch) this.cache.delete(keys.get(item) ?? item.hash);
      this.status = outcome.reason;
      this.emit();
      return;
    }
    this.setStatus();
  }

  // Quota or availability ended automatic scanning for this session.
  private blocked(): boolean {
    return this.status === "quota" || this.status === "unavailable";
  }

  private setStatus() {
    if (this.blocked()) return;
    this.status = this.inFlight > 0 ? "scanning" : "idle";
    this.emit();
  }

  private trim() {
    if (this.cache.size <= MAX_CACHE_ENTRIES) return;
    for (const [hash, entry] of this.cache) {
      if (this.cache.size <= MAX_CACHE_ENTRIES) break;
      if (entry.state !== "pending") this.cache.delete(hash);
    }
  }

  private async hashOf(text: string): Promise<string> {
    const known = this.hashes.get(text);
    if (known) return known;
    const hash = await this.hash(normalizeText(text));
    if (this.hashes.size >= MAX_CACHE_ENTRIES * 2) this.hashes.clear();
    this.hashes.set(text, hash);
    return hash;
  }

  // ---- reading ----

  // Marks an occurrence as dealt with (reviewed by the generator or dismissed), so
  // its badges stay away until its text or ranges change. The id is the
  // occurrence key from flagsFor.
  markHandled(id: string) {
    if (this.handled.has(id)) return;
    this.handled.add(id);
    this.emit();
  }

  // Badges for the sentences of `text`. Synchronous: only occurrences whose key
  // is already known carry one. `localRanges` are the Stage 0 ranges of the
  // field in the same document coordinates the pass saw, so each occurrence
  // looks its answer up under its own composed key.
  flagsFor(text: string, holdRanges: SentenceRange[] = [], localRanges: SentenceRange[] = []): SentenceFlag[] {
    const flags: SentenceFlag[] = [];
    for (const sentence of splitSentences(text)) {
      const hash = this.hashes.get(sentence.text);
      if (!hash) continue;
      if (this.isAllowed && !this.isAllowed(intentOccurrenceKey(hash, sentence.start, sentence.end), text)) continue;
      const id = occurrenceKey(hash, relativeRanges(sentence, localRanges));
      if (this.handled.has(id)) continue;
      const entry = this.cache.get(id);
      if (entry?.state !== "ready") continue;
      const categories = flagCategories(entry.scores);
      if (categories.length === 0) continue;
      if (holdRanges.some((range) => overlaps(range, sentence))) continue;
      flags.push({ id, start: sentence.start, end: sentence.end, text: sentence.text, categories, scores: entry.scores });
    }
    return flags;
  }

  // Test and debugging aid: how many sentences the detector holds an answer for.
  knownCount(): number {
    return this.cache.size;
  }
}

// Finds the sentence in `text` that reads exactly `sentenceText`. When it occurs
// more than once, the occurrence closest to `nearStart` wins.
export function locateSentence(text: string, sentenceText: string, nearStart: number): Sentence | null {
  let best: Sentence | null = null;
  for (const sentence of splitSentences(text)) {
    if (sentence.text !== sentenceText) continue;
    if (!best || Math.abs(sentence.start - nearStart) < Math.abs(best.start - nearStart)) best = sentence;
  }
  return best;
}

// Suggestions the generator computed for one sentence, moved from the sentence's
// own coordinates into the document's.
export function offsetSuggestions<T extends { start: number; end: number }>(suggestions: T[], by: number): T[] {
  return suggestions.map((suggestion) => ({ ...suggestion, start: suggestion.start + by, end: suggestion.end + by }));
}

// The next sentence the generator may start on its own: its correction
// probability is high, it was not tried before and nothing is running. One at a time.
export function nextPrefetch(
  flags: SentenceFlag[],
  tried: ReadonlySet<string>,
  jobs: Record<string, string>,
): SentenceFlag | null {
  if (Object.values(jobs).includes("analyzing")) return null;
  return flags.find((flag) => flag.scores.correction >= PREFETCH_THRESHOLD && !tried.has(flag.id) && !jobs[flag.id]) ?? null;
}
