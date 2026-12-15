// A grant covers an exact occurrence in a live document at one text epoch.
import type { SentenceRange } from "./types";
import { normalizeText, splitSentences } from "./text";

// A sentence occurrence in normalized coordinates, as splitSentences reports.
export type IntentSentence = {
  hash: string;
  start: number;
  end: number;
};

// The changed span in after-coordinates, or null when the change cannot be
// attributed to one exact span (programmatic set, restore, unknown source).
export type IntentChange = { start: number; end: number } | null;

// Trusted input types: direct typing, IME and line breaks, deletions by key,
// undo/redo of those, paste and cut the learner performed. Drag and drop,
// scripted sets and anything unreported are not trusted.
const TRUSTED_INPUT_TYPES = new Set([
  "insertText",
  "insertCompositionText",
  "insertFromComposition",
  "insertLineBreak",
  "insertParagraph",
  "insertFromPaste",
  "deleteContentBackward",
  "deleteContentForward",
  "deleteWordBackward",
  "deleteWordForward",
  "deleteSoftLineBackward",
  "deleteSoftLineForward",
  "deleteEntireSoftLine",
  "historyUndo",
  "historyRedo",
  "deleteByCut",
]);

export function isTrustedInputType(type: string | undefined | null, trusted: boolean): boolean {
  return trusted && typeof type === "string" && TRUSTED_INPUT_TYPES.has(type);
}

// Builds IntentSentences for normalized text. Hashing is injected so browser
// and test code share the policy without sharing WebCrypto.
export async function intentSentences(
  text: string,
  hash: (normalized: string) => Promise<string>,
): Promise<IntentSentence[]> {
  const normalized = normalizeText(text);
  const out: IntentSentence[] = [];
  for (const sentence of splitSentences(normalized)) {
    out.push({ hash: await hash(sentence.text), start: sentence.start, end: sentence.end });
  }
  return out;
}

/** Authorization belongs to this occurrence, independently of the cache key. */
export function intentOccurrenceKey(hash: string, start: number, end: number): string {
  return `${start}:${end}:${hash}`;
}

export function changedOccurrenceKeys(
  before: IntentSentence[],
  after: IntentSentence[],
  change: IntentChange,
): string[] {
  if (!change || change.end < change.start) return [];
  const unchanged = new Set(explicitOccurrenceKeys(before));
  return after.filter((sentence) => sentence.start < change.end && change.start < sentence.end)
    .map((sentence) => intentOccurrenceKey(sentence.hash, sentence.start, sentence.end))
    .filter((key) => !unchanged.has(key));
}

export function explicitOccurrenceKeys(scope: IntentSentence[]): string[] {
  return scope.map((sentence) => intentOccurrenceKey(sentence.hash, sentence.start, sentence.end));
}

/** Validates the beforeinput selection and the resulting trusted input event. */
export function attributedTextChange(
  before: string,
  after: string,
  selection: SentenceRange,
  afterCaret: number,
  inputType: string,
): IntentChange {
  if (before === after) return null;
  let { start, end } = selection;
  const removed = before.length - after.length;
  if (start === end && removed > 0) {
    if (inputType.endsWith("Backward")) start -= removed;
    else if (inputType.endsWith("Forward")) end += removed;
    else return null;
  }
  const changedEnd = after.length - (before.length - end);
  if (start < 0 || end > before.length || changedEnd < start || afterCaret !== changedEnd ||
    before.slice(0, start) !== after.slice(0, start) || before.slice(end) !== after.slice(changedEnd)) return null;
  return { start, end: changedEnd };
}

// Epoch-scoped allowlist of occurrence keys. Synchronous by design: observing
// a forget or a 409 drops every grant in the same tick the answer arrives.
export class TextIntentGate {
  private identityKey: string | null = null;
  private epoch = 0;
  private readonly granted = new Map<string, number>();
  private grantedText: string | null = null;
  private version = 0;
  // Bumped by every grant drop (forget, 409, scope reset, local forget).
  // The detector discards answers that land after a drop.
  private drops = 0;
  private readonly listeners = new Set<() => void>();
  private readonly dropListeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  // Notified only when grants are dropped. The editor clears L1 answers and
  // stale cloud suggestions here; the drop itself already happened.
  subscribeDrops = (listener: () => void): (() => void) => {
    this.dropListeners.add(listener);
    return () => {
      this.dropListeners.delete(listener);
    };
  };

  private emit() {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private emitDrop() {
    this.grantedText = null;
    this.drops += 1;
    this.emit();
    for (const listener of this.dropListeners) listener();
  }

  getVersion = (): number => this.version;
  getDropVersion = (): number => this.drops;

  scopeEpoch(): number {
    return this.epoch;
  }

  scopeIdentity(): string | null {
    return this.identityKey;
  }

  // Adopts a scope from /api/me. An identity change or an epoch increase
  // drops every grant; an older epoch never wins. Epoch zero means the
  // server reports no epoch yet; requests then omit knownEpoch.
  setScope(identityKey: string, epoch: number): boolean {
    if (!Number.isInteger(epoch) || epoch < 0) return false;
    if (identityKey !== this.identityKey) {
      this.identityKey = identityKey;
      this.epoch = epoch;
      this.granted.clear();
        this.emitDrop();
      return true;
    }
    if (epoch > this.epoch) {
      this.epoch = epoch;
      this.granted.clear();
      this.emitDrop();
      return true;
    }
    return false;
  }

  // The server answered 409 texts_forgotten: drop every grant. A valid epoch
  // is adopted; without one the scope still closes until the next /api/me.
  observeConflict(textEpoch: number | undefined): void {
    const valid = textEpoch !== undefined && Number.isInteger(textEpoch) && textEpoch >= 0;
    if (valid) this.epoch = Math.max(this.epoch, textEpoch as number);
    this.granted.clear();
    this.emitDrop();
  }

  isAllowed(key: string, text: string): boolean {
    if (!this.identityKey) return false;
    return this.epoch === 0 || (this.grantedText === text && this.granted.get(key) === this.epoch);
  }

  grant(text: string, keys: readonly string[]): void {
    if (!this.identityKey) return;
    if (this.grantedText !== text) this.granted.clear();
    this.grantedText = text;
    for (const key of keys) this.granted.set(key, this.epoch);
    if (keys.length > 0) this.emit();
  }

  // Local forget (Settings UI later): drops grants and closes the scope until
  // the server reports a fresh epoch. Draft text and local checks are untouched.
  localForget(): void {
    this.granted.clear();
    this.grantedText = null;
    this.identityKey = null;
    this.epoch = 0;
    this.emitDrop();
  }

}
