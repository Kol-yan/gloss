// The Mac settings webview's automatic check. The webview runs the offline
// Harper check in a Web Worker, asks the proofreader for sentences through
// Rust, and publishes one projection of the text back to Rust, which keeps
// text capture, positions and drawing. The decisions (which sentences go to
// the model and when, merge, rows, Fix all) come from the shared check
// pipeline. Platform calls are arguments, so tests run the same entry on the
// exact payloads Rust sends.
import type { Suggestion } from "../../src/shared/contracts";
import { AdviceCheck } from "../../src/shared/writing/advice-check";
import {
  CHECK_BATCH_MAX_TEXT_LENGTH,
  MAX_CHECKS_IN_FLIGHT,
  WRITING_MODEL_WARM_TTL_MS,
  SentenceCheckSession,
  buildCheckRows,
  firstPause,
  fixAllCandidates,
  mayLeaveNow,
  mergeCheckSuggestions,
  nextPause,
  sentenceReady,
  sentencesGone,
  waitForWritingModel,
  type CheckBatch,
  type CheckRow,
  type CheckSuggestion,
} from "../../src/shared/writing/check-pipeline";
import { respectDictionary } from "../../src/shared/writing/dictionary";
import type { SentenceRange } from "../../src/shared/writing/types";
import { checkLanguagesFromRevision } from "../../src/shared/writing/check-languages";
import { checkedText, notOwnUse } from "../../src/shared/writing/checked-text";
import { splitSentences, type Sentence } from "../../src/shared/writing/text";
import { AI_OFF_NOTE } from "../../src/shared/writing/unchecked-note";
import { completeThirdPersonNegativePair, verifyLocalFix } from "../../src/shared/writing/local-fixes";

// A sentence a model request never carries: fewer words than a model check
// needs, or one fragment longer than a single request. Publish waits for the
// device check of this text, so that part of the sentence is named as done.
const TOO_SHORT_FOR_AI_NOTE = "Too short for an AI check.";
const TOO_LONG_FOR_AI_NOTE = "Too long for one AI check.";

function unreadByModelNote(text: string, session: SentenceCheckSession, revision: string | null): string | null {
  const positions = splitSentences(text);
  const covered = checkedText(text, checkLanguagesFromRevision(revision)).starts;
  if (positions.some(({ start, text: sentence }) => covered.has(start) && sentence.length > CHECK_BATCH_MAX_TEXT_LENGTH)) {
    return TOO_LONG_FOR_AI_NOTE;
  }
  const pending = new Set(session.pending(text).map(({ start }) => start));
  return positions.some((position) => pending.has(position.start) && !sentenceReady(position, null, 0))
    ? TOO_SHORT_FOR_AI_NOTE : null;
}

export const LOCAL_CHECK_EVENT = "automatic-local-check";
export const CHECK_RESET_EVENT = "automatic-check-reset";
export const CHECK_DETACH_EVENT = "automatic-check-detach";
export const CHECK_RETRY_EVENT = "automatic-check-retry";
/** Comes before a retry when the person pressed "Check with AI". */
export const CHECK_RELEASE_EVENT = "automatic-check-release";
export const CHECK_DISMISSED_EVENT = "automatic-check-dismissed";

/** One local check request. `generation` is the field session; `elapsedMs`
 * is how long the text had been settled when Rust sent the request.
 * `textEpoch` is the server text epoch Rust synced for this origin (0 while
 * unknown or nothing forgotten); `authorized` carries the authorized occurrences
 * of this field for that epoch: exact normalized sentences with their index among
 * the identical sentences of the field. Both are absent on older readers, which
 * means the epoch-zero path. */
export type AuthorizedSentence = { sentence: string; occurrence: number };
export type CheckOrigin = "focus" | "typing";

/** The verified write-back behind a local request (accept or undo): the
 * whole normalized text before the write and the applied edits in its
 * coordinates. The session derives the changed sentences from it. */
export type LocalCheckApplied = {
  before: string;
  edits: { start: number; end: number; replacement: string }[];
};

export type LocalCheckRequest = {
  token: number;
  generation: number;
  text: string;
  elapsedMs: number;
  applied?: LocalCheckApplied;
  /** What was dictated in the last moments. */
  spoken?: string;
  /** Why Rust asked for this check, decided where the field and text
   * change are known. Absent on older readers: the scope then falls back
   * to telling a refocus from a text change itself. */
  origin?: CheckOrigin;
  caret?: number;
  textEpoch?: number;
  authorized?: AuthorizedSentence[];
};

/** Reads the event payload; null for anything that is not a full request. */
export function parseLocalCheckRequest(payload: unknown): LocalCheckRequest | null {
  if (typeof payload !== "object" || payload === null) return null;
  const request = payload as Record<string, unknown>;
  const { token, generation, text, elapsedMs, caret, textEpoch, authorized, origin, applied, spoken } = request;
  if (!Number.isSafeInteger(token) || !Number.isSafeInteger(generation)) return null;
  if (typeof text !== "string" || typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0) return null;
  if (origin !== undefined && origin !== "focus" && origin !== "typing") return null;
  if (caret !== undefined && (typeof caret !== "number" || !Number.isSafeInteger(caret) || caret < 0 || caret > text.length)) return null;
  if (textEpoch !== undefined && (!Number.isSafeInteger(textEpoch) || (textEpoch as number) < 0)) return null;
  if (authorized !== undefined
    && (!Array.isArray(authorized) || authorized.length > 64 || authorized.some((entry) => {
      if (typeof entry !== "object" || entry === null) return true;
      const candidate = entry as Partial<AuthorizedSentence>;
      return typeof candidate.sentence !== "string"
        || !Number.isSafeInteger(candidate.occurrence)
        || (candidate.occurrence as number) < 0;
    }))) return null;
  if (spoken !== undefined && typeof spoken !== "string") return null;
  if (applied !== undefined && !parseApplied(applied, text)) return null;
  return {
    token: token as number,
    generation: generation as number,
    text,
    elapsedMs,
    ...(applied === undefined ? {} : { applied: applied as LocalCheckApplied }),
    ...(spoken === undefined ? {} : { spoken }),
    ...(origin === undefined ? {} : { origin: origin as CheckOrigin }),
    ...(caret === undefined ? {} : { caret }),
    ...(textEpoch === undefined ? {} : { textEpoch: textEpoch as number }),
    ...(authorized === undefined ? {} : { authorized: authorized as AuthorizedSentence[] }),
  };
}

function parseApplied(value: unknown, text: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  const applied = value as Partial<LocalCheckApplied>;
  if (typeof applied.before !== "string" || !Array.isArray(applied.edits) || applied.edits.length === 0) return false;
  let previousEnd = 0;
  for (const edit of applied.edits) {
    if (typeof edit !== "object" || edit === null) return false;
    const { start, end, replacement } = edit as { start?: unknown; end?: unknown; replacement?: unknown };
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return false;
    if ((start as number) < previousEnd || (end as number) < (start as number) || (end as number) > applied.before.length) return false;
    if (typeof replacement !== "string") return false;
    previousEnd = end as number;
  }
  void text;
  return true;
}

type FixPlace = Pick<Suggestion, "start" | "end" | "original" | "replacement">;
export type DismissedChange = { token: number; text: string; restored: boolean; fixes: FixPlace[] };

/** Reads what Rust says after Dismiss (or its Undo); null for anything else. */
export function parseDismissedChange(payload: unknown): DismissedChange | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { token, text, restored, fixes } = payload as Record<string, unknown>;
  if (!Number.isSafeInteger(token) || typeof text !== "string" || typeof restored !== "boolean" || !Array.isArray(fixes)) return null;
  const valid = fixes.every((fix: unknown) => {
    const { start, end, original, replacement } = (fix ?? {}) as Partial<FixPlace>;
    return Number.isSafeInteger(start) && Number.isSafeInteger(end)
      && typeof original === "string" && typeof replacement === "string";
  });
  return valid ? { token: token as number, text, restored, fixes: fixes as FixPlace[] } : null;
}

/** Names one fix by its sentence, so it stays the same fix when text before
 * the sentence changes. Null when its range is not in `text`. */
function dismissedFixKey(text: string, fix: FixPlace): string | null {
  if (text.slice(fix.start, fix.end) !== fix.original) return null;
  const sentence = splitSentences(text).filter(({ start }) => start <= fix.start).pop();
  return JSON.stringify([sentence?.text ?? "", fix.start - (sentence?.start ?? 0), fix.original, fix.replacement]);
}

export type GenerationGate = {
  /** True when a request of this generation may run. Newer generations
   * become current; older ones are refused from now on. */
  admit(generation: number): boolean;
  /** Reset to a generation. Refused when older than the current one; the
   * caller then drops its cache and timers. */
  reset(generation: number): boolean;
};

export function createGenerationGate(): GenerationGate {
  let current = 0;
  const valid = (generation: number) => Number.isSafeInteger(generation) && generation >= 0;
  return {
    admit(generation) {
      if (!valid(generation) || generation < current) return false;
      current = generation;
      return true;
    },
    reset(generation) {
      if (!valid(generation) || generation < current) return false;
      current = generation;
      return true;
    },
  };
}

/** The worker surface the checker uses; a Web Worker satisfies it. */
export type CheckWorker = {
  postMessage(message: { id: number; text: string }): void;
  terminate(): void;
  onmessage: ((event: { data: { id: number; suggestions: Suggestion[]; ok?: boolean } | { ready: true } }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

/** A check whose text is no longer the newest one gets this long to finish.
 * Then its worker stops: a long text can take minutes, and the field the
 * person is in must not wait for the one they left. */
export const REPLACED_CHECK_GRACE_MS = 500;
/** Finished checks kept in memory, so a return to a text shows at once. */
const REMEMBERED_CHECKS = 24;

/** A check that did not run is started again in a new worker after each of
 * these pauses. After the last one the check is reported as unavailable. */
export const LOCAL_CHECK_RETRY_MS = [300, 1_500];
/** A check that takes longer than this counts as stuck. */
export const LOCAL_CHECK_LIMIT_MS = 120_000;

/** Fixed codes only: a report never carries text or an error message. */
export type LocalCheckFault = "load" | "worker" | "start" | "timeout";
export type LocalCheckReport =
  /** A request arrived. `failing`: the last check could not run. */
  | { state: "received"; token: number; failing: boolean }
  | { state: "retrying"; attempt: number; reason: LocalCheckFault }
  | { state: "failed"; reason: LocalCheckFault }
  | { state: "working" };

export type LocalChecker = {
  /** Starts the worker, which loads the checker, before there is a text. */
  warm(): void;
  /** Harper findings for `text`, or null when the check could not run even
   * after new attempts: that is not a text without mistakes. One check runs
   * at a time and only the newest waits: a text replaced while waiting is
   * never checked and resolves with []. A text checked before answers from
   * memory. */
  check(text: string): Promise<Suggestion[] | null>;
  verify(text: string): Promise<Suggestion[] | null>;
  /** The last check could not run, and none has worked since. */
  failing(): boolean;
  /** Drops the remembered texts and their findings. */
  forget(): void;
  /** Stops the worker and releases every waiting check with []. */
  dispose(): void;
};

/** Runs the offline check in one worker that is started by warm() or on first use. A
 * worker error stops it, releases every waiting check and starts a new one
 * for the next request. */
export function createLocalChecker(
  createWorker: () => CheckWorker,
  timers: Pick<CheckTimers, "setTimer" | "clearTimer"> = browserTimers,
  report: (report: LocalCheckReport) => void = () => undefined,
): LocalChecker {
  let worker: CheckWorker | null = null;
  // The worker said the checker is loaded, or has answered once.
  let loaded = false;
  let nextId = 0;
  let disposed = false;
  let fault: LocalCheckFault = "worker";
  const waiting = new Map<number, (suggestions: Suggestion[] | null) => void>();

  function releaseAll(): void {
    const released = [...waiting.values()];
    waiting.clear();
    for (const release of released) release(null);
  }

  function stopWorker(): void {
    const stopping = worker;
    worker = null;
    stopping?.terminate();
    releaseAll();
  }

  function start(): CheckWorker {
    if (worker) return worker;
    const started = createWorker();
    loaded = false;
    started.onmessage = (event) => {
      if (worker === started && !loaded) {
        loaded = true;
        // A newer text may have waited through the loading.
        if (next) makeWay();
      }
      if ("ready" in event.data) return;
      if (event.data.ok === false) fault = "load";
      const release = waiting.get(event.data.id);
      waiting.delete(event.data.id);
      release?.(event.data.ok !== false && Array.isArray(event.data.suggestions) ? event.data.suggestions : null);
    };
    started.onerror = () => {
      if (worker !== started) return;
      fault = "worker";
      stopWorker();
    };
    worker = started;
    return started;
  }

  function verify(text: string): Promise<Suggestion[] | null> {
    return new Promise((resolve) => {
      let target: CheckWorker;
      try {
        target = start();
      } catch {
        fault = "start";
        resolve(null);
        return;
      }
      nextId += 1;
      const id = nextId;
      waiting.set(id, resolve);
      try {
        target.postMessage({ id, text });
      } catch {
        fault = "start";
        waiting.delete(id);
        resolve(null);
      }
    });
  }

  // Typing in a long text asks for checks faster than they finish. Without
  // this limit the worker works through every old version of the text first.
  type Check = { text: string; resolve: (suggestions: Suggestion[] | null) => void };
  let running: string | null = null;
  let next: Check | null = null;
  let grace: unknown = null;
  let limit: unknown = null;
  let pause: unknown = null;
  // The running check was stopped for a newer text; that is no failure.
  let replaced = false;
  let unavailable = false;
  // Oldest first.
  const remembered = new Map<string, Suggestion[]>();
  // Counts forget(): a check that began before it is not remembered.
  let memoryVersion = 0;

  function stopGrace(): void {
    if (grace !== null) timers.clearTimer(grace);
    grace = null;
  }

  /** Releases the running check, which starts the waiting one. */
  function makeWay(): void {
    // Loading can take many seconds on a busy Mac. A new worker would begin
    // again, and the person who types would never get a result.
    if (!loaded) return;
    grace ??= timers.setTimer(() => {
      grace = null;
      if (!next || next.text === running || pause !== null) return;
      replaced = true;
      stopWorker();
    }, REPLACED_CHECK_GRACE_MS);
  }

  function remember(text: string, found: Suggestion[]): void {
    remembered.delete(text);
    remembered.set(text, found);
    for (const oldest of remembered.keys()) {
      if (remembered.size <= REMEMBERED_CHECKS) break;
      remembered.delete(oldest);
    }
  }

  function runNext(attempt: number): boolean {
    const waitingCheck = next;
    next = null;
    if (!waitingCheck) return false;
    const known = remembered.get(waitingCheck.text);
    if (known) waitingCheck.resolve(known);
    else run(waitingCheck, attempt);
    return true;
  }

  function run(check: Check, attempt = 1): void {
    const { text, resolve } = check;
    running = text;
    replaced = false;
    const version = memoryVersion;
    limit = timers.setTimer(() => {
      limit = null;
      fault = "timeout";
      stopWorker();
    }, LOCAL_CHECK_LIMIT_MS);
    void verify(text).then((found) => {
      running = null;
      stopGrace();
      if (limit !== null) timers.clearTimer(limit);
      limit = null;
      if (found) {
        if (version === memoryVersion) remember(text, found);
        if (unavailable) report({ state: "working" });
        unavailable = false;
        resolve(found);
        runNext(1);
      } else if (disposed || replaced) {
        resolve([]);
        runNext(1);
      } else {
        failed(check, attempt);
      }
    });
  }

  function failed(check: Check, attempt: number): void {
    // A worker that could not load or answer is not used again.
    stopWorker();
    const wait = fault === "timeout" ? undefined : LOCAL_CHECK_RETRY_MS[attempt - 1];
    if (wait === undefined) {
      unavailable = true;
      report({ state: "failed", reason: fault });
      check.resolve(null);
      runNext(1);
      return;
    }
    report({ state: "retrying", attempt, reason: fault });
    // Newer texts wait for the new attempt, which takes the newest of them.
    running = check.text;
    pause = timers.setTimer(() => {
      pause = null;
      running = null;
      if (!next) run(check, attempt + 1);
      else {
        check.resolve([]);
        runNext(attempt + 1);
      }
    }, wait);
  }

  return {
    warm() {
      if (disposed) return;
      try {
        start();
      } catch {
        // The first check starts it again and reports the fault.
      }
    },
    check(text) {
      return new Promise((resolve) => {
        const known = remembered.get(text);
        if (known) {
          // Whatever waits is older than this text.
          next?.resolve([]);
          next = null;
          remember(text, known);
          resolve(known);
          return;
        }
        if (running === null) {
          run({ text, resolve });
          return;
        }
        next?.resolve([]);
        next = { text, resolve };
        makeWay();
      });
    },
    verify,
    failing: () => unavailable,
    forget() {
      memoryVersion += 1;
      remembered.clear();
    },
    dispose() {
      disposed = true;
      stopGrace();
      for (const timer of [limit, pause]) if (timer !== null) timers.clearTimer(timer);
      limit = pause = null;
      next?.resolve([]);
      next = null;
      stopWorker();
    },
  };
}

export type ProofreadOutcome =
  | {
      status: "ready"; suggestions: Suggestion[]; textHash: string; unknown?: number[]; outdated?: number[];
      textEpoch?: number; decisionsRevision?: number; settingsRevision?: string;
    }
  | { status: "deferred"; retryAtMs?: number }
  | { status: "failed"; epoch?: number; aiOff?: true };

/** Reads the answer of `proofread_auto_check`. Anything that is not one of
 * the three shapes counts as a failure. A failure may carry the server text
 * epoch learned from a 409: the scope then drops its session answers and
 * waits for a fresh qualifying action. */
export function parseProofreadOutcome(value: unknown): ProofreadOutcome {
  if (typeof value !== "object" || value === null) return { status: "failed" };
  const answer = value as Record<string, unknown>;
  if (answer.status === "ready") {
    if (!Array.isArray(answer.suggestions) || typeof answer.textHash !== "string") return { status: "failed" };
    const { unknown, outdated } = answer;
    const positions = (value: unknown) => value === undefined
      || (Array.isArray(value) && value.every((index) => Number.isSafeInteger(index) && (index as number) >= 0));
    if (!positions(unknown) || !positions(outdated)) return { status: "failed" };
    const revision = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const { textEpoch, decisionsRevision, settingsRevision } = answer;
    if ((textEpoch !== undefined && revision(textEpoch) === undefined)
      || (decisionsRevision !== undefined && revision(decisionsRevision) === undefined)
      || (settingsRevision !== undefined && typeof settingsRevision !== "string")) {
      return { status: "failed" };
    }
    return {
      status: "ready",
      suggestions: answer.suggestions as Suggestion[],
      textHash: answer.textHash,
      ...(unknown === undefined ? {} : { unknown: unknown as number[] }),
      ...(outdated === undefined ? {} : { outdated: outdated as number[] }),
      ...(textEpoch === undefined ? {} : { textEpoch: textEpoch as number }),
      ...(decisionsRevision === undefined ? {} : { decisionsRevision: decisionsRevision as number }),
      ...(settingsRevision === undefined ? {} : { settingsRevision: settingsRevision as string }),
    };
  }
  if (answer.status === "deferred") {
    return typeof answer.retryAtMs === "number" && Number.isFinite(answer.retryAtMs)
      ? { status: "deferred", retryAtMs: answer.retryAtMs }
      : { status: "deferred" };
  }
  const epoch = (answer as { epoch?: unknown }).epoch;
  if (answer.status === "failed" && answer.aiOff === true) return { status: "failed", aiOff: true };
  return epoch === undefined || (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0)
    ? { status: "failed", ...(epoch === undefined ? {} : { epoch }) }
    : { status: "failed" };
}

/** How often the attached field re-reads the check-memory state while it
 * shows model fixes, so a dismissal made elsewhere hides within this long. */
export const DECISIONS_POLL_MS = 10_000;
/** The dictionary is read again at most this often while the person writes, so
 * a word added in the browser counts here too. */
export const DICTIONARY_READ_MS = 5_000;

export type CheckMemoryStateAnswer = { textEpoch: number; decisionsRevision: number; settingsRevision?: string };
export type CheckMemoryDismissedAnswer = CheckMemoryStateAnswer & { keys: string[] };

function parseRevisionState(value: unknown): CheckMemoryStateAnswer | null {
  if (typeof value !== "object" || value === null) return null;
  const answer = value as Record<string, unknown>;
  const { textEpoch, decisionsRevision, settingsRevision } = answer;
  if (typeof textEpoch !== "number" || !Number.isSafeInteger(textEpoch) || textEpoch < 0) return null;
  if (typeof decisionsRevision !== "number" || !Number.isSafeInteger(decisionsRevision) || decisionsRevision < 0) return null;
  if (settingsRevision !== undefined && typeof settingsRevision !== "string") return null;
  return {
    textEpoch,
    decisionsRevision,
    ...(settingsRevision === undefined ? {} : { settingsRevision }),
  };
}

/** Reads the answer of `check_memory_state`; null for anything else. */
export function parseCheckMemoryState(value: unknown): CheckMemoryStateAnswer | null {
  return parseRevisionState(value);
}

/** Reads the answer of `check_memory_dismissed`; null for anything else. */
export function parseCheckMemoryDismissed(value: unknown): CheckMemoryDismissedAnswer | null {
  const state = parseRevisionState(value);
  if (!state || typeof value !== "object" || value === null) return null;
  const keys = (value as Record<string, unknown>).keys;
  if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string")) return null;
  return { ...state, keys: keys as string[] };
}

/** A counter that only goes up. Rust refuses a `complete_auto_check` whose
 * sequence is not higher than the last one for the same field and session,
 * so calls that arrive out of order cannot overwrite newer results. */
export function createPublishSequence(): () => number {
  let last = 0;
  return () => {
    last += 1;
    return last;
  };
}

/** The sequence of this webview. It is not reset by a check reset. */
export const nextPublishSequence = createPublishSequence();

/** A suggestion with its checking flag: true while its sentence waits for the model. */
export type FlaggedSuggestion = Suggestion & { checking: boolean };

export type FlaggedRow = Omit<CheckRow, "suggestion"> & {
  suggestion: CheckSuggestion & { checking: boolean };
};

export type CheckProjection = {
  suggestions: FlaggedSuggestion[];
  rows: FlaggedRow[];
  /** Row ids of the word rows Fix all may apply: single device fixes, none of them waiting. */
  fixableIds: string[];
};

/** Turns the local findings and the model fixes of one text into what Rust
 * shows: the merged list, the rows, and the Fix all ids. A row (and each of
 * its suggestions) is checking when its sentence is still waiting for the
 * model; such a row is shown but cannot be accepted or fixed in bulk yet. */
export function projectCheck(
  text: string,
  locals: readonly Suggestion[],
  model: readonly Suggestion[],
  pendingRanges: readonly SentenceRange[],
  dismissed?: (suggestion: Suggestion) => boolean,
  dictionary: readonly string[] = [],
): CheckProjection {
  const merged = mergeCheckSuggestions(text, locals, model, dismissed, dictionary);
  const rows = buildCheckRows(text, merged);
  const checkingIds = new Set<string>();
  for (const row of rows) {
    const waiting = row.suggestion.source === "ai"
      && pendingRanges.some((range) => range.start < row.sentenceEnd && range.end > row.sentenceStart);
    if (!waiting) continue;
    checkingIds.add(row.id);
    for (const id of row.memberIds) checkingIds.add(id);
  }
  const suggestions = merged.map((suggestion) => ({ ...suggestion, checking: checkingIds.has(suggestion.id) }));
  const flaggedRows: FlaggedRow[] = rows.map((row) => ({
    ...row,
    suggestion: { ...row.suggestion, checking: checkingIds.has(row.id) },
  }));
  const wordRowIds = new Set(rows.filter((row) => !row.group).map((row) => row.id));
  const fixableIds = fixAllCandidates(text, suggestions.filter((s) => !s.checking))
    .map((s) => s.id)
    .filter((id) => wordRowIds.has(id));
  return { suggestions, rows: flaggedRows, fixableIds };
}

export type CompleteAutoCheckArgs = {
  token: number;
  generation: number;
  text: string;
  sequence: number;
  localSuggestions: Suggestion[];
  suggestions: Suggestion[];
  rows: unknown[];
  fixableIds: string[];
  /** A sentence stays out of AI because it has a key or a card number. */
  heldBack: boolean;
  /** AI has not looked at a part of the text and will not by itself: the
   * window offers "Check with AI" instead of saying that all is good. */
  aiWaits: boolean;
  /** Why a part of the text stays unchecked, or null. */
  notChecked: string | null;
  /** [start, end] of every part where a learned word does not count: code, quoted words, other languages. */
  skipped: Array<[number, number]>;
  pending: boolean;
};

/** The flat argument object of `complete_auto_check`. `pending` is true while
 * any sentence still waits for the model. */
export function completeAutoCheckArgs(
  input: Omit<CompleteAutoCheckArgs, "pending" | "sequence"> & { pendingRanges: readonly SentenceRange[] },
  sequence: number,
): CompleteAutoCheckArgs {
  const { pendingRanges, ...rest } = input;
  return { ...rest, sequence, pending: pendingRanges.length > 0 };
}

export type CheckTimers = {
  setTimer(run: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
};

export type AutomaticCheckDeps = {
  invoke: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  listen: <T>(event: string, handler: (payload: T) => void) => Promise<() => void>;
  createWorker: () => CheckWorker;
  timers?: Partial<CheckTimers>;
  /** The learner's dictionary as gloss on this Mac has it; null when it did not answer. */
  readDictionary?: () => Promise<readonly string[] | null>;
  modelLoading?: () => Promise<boolean>;
};

const browserTimers: CheckTimers = {
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

type ModelRequestReason = "typing" | "focus" | "retry" | "resume";

type LateWrite = LocalCheckApplied & { after: string };

type Flight = { written: LateWrite[] };

type Scope = {
  token: number;
  generation: number;
  text: string | null;
  locals: Suggestion[] | null;
  // The offline check did not run for this text: `locals` is empty only so
  // that the model's fixes can show, and the next request checks again.
  localFailed: boolean;
  verified: Set<string>;
  ticket: number;
  // False after a soft detach: no new model request, nothing published.
  attached: boolean;
  // Paid requests of this field that are on their way. Each keeps the fixes
  // written while it was out: its answer is moved through them, so a corrected
  // sentence needs no request of its own.
  flights: Set<Flight>;
  warmingModel: boolean;
  warmedAt: number;
  // Null when no paid model check is armed: focus and refocus never set it.
  dueAt: number | null;
  editedAt: number;
  caret: number | null;
  timer: unknown;
  modelReason: ModelRequestReason;
  retryProvider: boolean;
  // Memory lookups on their way: nothing is known about the text until then.
  lookups: number;
  cacheCounted: boolean;
  // The server text epoch of the last local request (0 while unknown or
  // nothing forgotten), and the authorized occurrences for it: exact
  // sentences mapped to their indices among the identical sentences.
  epoch: number;
  authorized: Map<string, Set<number>>;
  // Check-memory revisions last adopted by this scope: the dismissal
  // revision the poll starts from, the settings revision answers were
  // computed under, and when the state was last read (null: never).
  decisionsRevision: number | null;
  // Highest reply/state revision seen but not yet applied: dismissed keys
  // between decisionsRevision and this are still owed a fetch.
  seenDecisionsRevision: number | null;
  settingsRevision: string | null;
  lastDecisionsReadAt: number | null;
  decisionsTimer: unknown;
  decisionsBusy: boolean;
};

/** Starts the Mac check in the settings webview. Returns a handle whose
 * dispose stops the worker and the listeners. */
export function startAutomaticCheck(deps: AutomaticCheckDeps): {
  dispose(): void;
  settingsChanged(): void;
  setDictionary(words: readonly string[]): void;
} {
  const timers: CheckTimers = { ...browserTimers, ...deps.timers };
  const gate = createGenerationGate();
  const report = (state: LocalCheckReport) => {
    void call("report_local_check", { report: state }).catch(() => undefined);
  };
  const checker = createLocalChecker(deps.createWorker, timers, report);
  checker.warm();
  const session = new SentenceCheckSession();
  const advice = new AdviceCheck(
    (text) => checker.verify(text),
    () => {
      if (scope && !disposed) publish(scope);
    },
  );
  // Focus memory lookups already made for a field token and text version.
  // Cleared on a generation reset or a text-epoch advance.
  const memoryLookups = new Map<number, string>();
  // Fixes the person dismissed on the Mac. Rust hides them itself; here they
  // only stop holding back the AI wording of their sentence.
  const dismissedFixes = new Set<string>();
  let generation = -1;
  let pausedUntil = 0;
  // Bumped whenever the provider pause is applied or cleared, so an answer
  // that left before a "Try again", a generation reset or a successful
  // answer cannot park (or lift) a newer pause when it finally lands.
  let pauseEpoch = 0;
  // Paid requests on their way, over all fields.
  let flying = 0;
  let scope: Scope | null = null;
  let disposed = false;
  // The server said that AI is switched off, and has not answered since.
  let aiOff = false;
  let settingsReadAt: number | null = null;
  let settingsReading = false;
  let dictionary: readonly string[] = [];
  let dictionaryReadAt: number | null = null;

  const call = <T>(command: string, args: Record<string, unknown>): Promise<T> => {
    try {
      return deps.invoke<T>(command, args);
    } catch (error) {
      return Promise.reject(error);
    }
  };

  function stopTimer(target: Scope): void {
    if (target.timer !== null) timers.clearTimer(target.timer);
    target.timer = null;
  }

  function stopDecisionsTimer(target: Scope): void {
    if (target.decisionsTimer !== null) timers.clearTimer(target.decisionsTimer);
    target.decisionsTimer = null;
  }

  /** Adopts revisions carried on a proofread reply or a state read. A changed
   * settings revision drops the session answers (dismissals stay) so the
   * next lookup asks memory under the new settings and never the model. */
  function noteRevisions(
    target: Scope,
    answer: { textEpoch?: number; decisionsRevision?: number; settingsRevision?: string },
  ): boolean {
    let settingsChanged = false;
    if (answer.textEpoch !== undefined && answer.textEpoch > target.epoch) adoptEpoch(target, answer.textEpoch);
    if (answer.decisionsRevision !== undefined) {
      // A reply revision is authoritative only as the first baseline (the
      // server filtered that reply itself). Once fixes are on screen, a
      // newer revision is merely seen: the keys behind it are fetched by
      // the poll before the applied revision may advance.
      if (target.decisionsRevision === null) target.decisionsRevision = answer.decisionsRevision;
      target.seenDecisionsRevision = Math.max(target.seenDecisionsRevision ?? 0, answer.decisionsRevision);
      target.lastDecisionsReadAt = timers.now();
    }
    if (answer.settingsRevision !== undefined) {
      if (target.settingsRevision !== null && target.settingsRevision !== answer.settingsRevision) {
        settingsChanged = true;
        session.reset({ keepDismissals: true });
        memoryLookups.delete(target.token);
        target.cacheCounted = false;
      }
      target.settingsRevision = answer.settingsRevision;
      session.applySettings(answer.settingsRevision);
    }
    return settingsChanged;
  }

  /** Learns what may be checked. Replies carry it, but a sentence that is
   * left out gets no reply, so a text with such a sentence asks for it; this
   * also catches a change made in the browser. */
  async function readSettings(target: Scope, force = false): Promise<void> {
    if (settingsReading || target.text === null || (!force && !session.leavesOut(target.text))) return;
    if (!force && settingsReadAt !== null && timers.now() - settingsReadAt < DECISIONS_POLL_MS) return;
    settingsReading = true;
    const epoch = target.epoch;
    try {
      const state = parseCheckMemoryState(await call("check_memory_state", {}).catch(() => null));
      if (!state || disposed || scope !== target || target.epoch !== epoch) return;
      settingsReadAt = timers.now();
      const before = target.settingsRevision;
      noteRevisions(target, { settingsRevision: state.settingsRevision });
      if (target.settingsRevision === before || !target.attached || target.text === null) return;
      // What may be checked now is read from memory now; a model check still
      // needs typing, as for any text.
      memoryLookups.delete(target.token);
      if (target.dueAt === null) await lookupMemory(target, target.text);
      if (scope !== target) return;
      scheduleModel(target);
      publish(target);
    } finally {
      settingsReading = false;
    }
  }

  function setDictionary(words: readonly string[]): void {
    if (disposed || JSON.stringify(words) === JSON.stringify(dictionary)) return;
    dictionary = [...words];
    if (scope) publish(scope);
  }

  async function readDictionary(): Promise<void> {
    if (!deps.readDictionary) return;
    if (dictionaryReadAt !== null && timers.now() - dictionaryReadAt < DICTIONARY_READ_MS) return;
    dictionaryReadAt = timers.now();
    const words = await deps.readDictionary();
    if (words) setDictionary(words);
    // Not ready yet: the next check asks again.
    else dictionaryReadAt = null;
  }

  function showsModelFixes(target: Scope): boolean {
    if (target.text === null) return false;
    return session.results(target.text)
      .some(({ suggestion }) => suggestion.source === "ai");
  }

  /** Arms the next state read one poll interval after the last one, while the
   * attached field shows model fixes. Stopped as soon as none are shown. */
  function updateDecisionsPolling(target: Scope): void {
    if (scope !== target || !target.attached || target.decisionsBusy) return;
    if (!showsModelFixes(target)) {
      stopDecisionsTimer(target);
      return;
    }
    if (target.decisionsTimer !== null) return;
    const pending = target.seenDecisionsRevision !== null
      && target.seenDecisionsRevision > (target.decisionsRevision ?? 0);
    const last = target.lastDecisionsReadAt;
    const delay = last === null ? 0 : pending
      ? Math.max(0, last + 1000 - timers.now())
      : Math.max(0, last + DECISIONS_POLL_MS - timers.now());
    target.decisionsTimer = timers.setTimer(() => {
      target.decisionsTimer = null;
      void pollDecisions(target);
    }, delay);
  }

  async function pollDecisions(target: Scope): Promise<void> {
    if (disposed || target.decisionsBusy || scope !== target || !target.attached || !showsModelFixes(target)) return;
    target.decisionsBusy = true;
    target.lastDecisionsReadAt = timers.now();
    const epochAtStart = target.epoch;
    try {
      const state = parseCheckMemoryState(await call("check_memory_state", {}).catch(() => null));
      // A forget/epoch change during the read discards the late answer:
      // its revision belongs to the forgotten texts.
      if (!state || scope !== target || !target.attached || target.epoch !== epochAtStart) return;
      const text = target.text;
      const knownBefore = target.decisionsRevision ?? 0;
      const settingsChanged = noteRevisions(target, state);
      const wanted = Math.max(state.decisionsRevision, target.seenDecisionsRevision ?? 0);
      if (wanted > knownBefore) {
        const dismissed = parseCheckMemoryDismissed(
          await call("check_memory_dismissed", { since: knownBefore }).catch(() => null),
        );
        if (scope !== target || !target.attached || target.epoch !== epochAtStart) return;
        if (dismissed) {
          session.applyDismissed(dismissed.keys);
          target.decisionsRevision = dismissed.decisionsRevision;
          target.seenDecisionsRevision = Math.max(target.seenDecisionsRevision ?? dismissed.decisionsRevision, dismissed.decisionsRevision);
          noteRevisions(target, { settingsRevision: dismissed.settingsRevision });
        }
        // On failure the applied revision stays at knownBefore: the next
        // poll retries the same since instead of skipping the keys.
      }
      if (settingsChanged && text !== null && scope === target && target.text === text) {
        await lookupMemory(target, text);
      }
    } finally {
      target.decisionsBusy = false;
      if (scope === target && target.attached) publish(target);
    }
  }

  function open(token: number, generation: number): Scope {
    if (scope && scope.token === token && scope.generation === generation) return scope;
    const previous = scope?.generation === generation ? scope : null;
    if (scope) {
      stopTimer(scope);
      stopDecisionsTimer(scope);
    }
    scope = {
      token,
      generation,
      text: null,
      locals: null,
      localFailed: false,
      verified: new Set(),
      ticket: 0,
      attached: true,
      flights: new Set(),
      warmingModel: false,
      warmedAt: -Infinity,
      dueAt: null,
      editedAt: 0,
      caret: null,
      timer: null,
      modelReason: "focus",
      retryProvider: false,
      lookups: 0,
      cacheCounted: false,
      epoch: previous?.epoch ?? 0,
      authorized: new Map(),
      decisionsRevision: previous?.decisionsRevision ?? null,
      seenDecisionsRevision: previous?.seenDecisionsRevision ?? null,
      settingsRevision: previous?.settingsRevision ?? null,
      lastDecisionsReadAt: previous?.lastDecisionsReadAt ?? null,
      decisionsTimer: null,
      decisionsBusy: false,
    };
    return scope;
  }

  // Publishes only when the scope is still current, attached, and its local
  // check has finished for the latest text: merged rows are never built from
  // a model answer alone.
  function publish(target: Scope): void {
    if (scope !== target || !target.attached || target.text === null || target.locals === null) return;
    const text = target.text;
    // Only sentences a paid model check can send count as waiting; focus
    // never marks rows checking.
    const waitingModel = target.dueAt !== null || target.flights.size > 0;
    const pendingEligible = (position: Sentence): boolean =>
      sentenceReady(position, null, 0);
    const unanswered = session.pending(text, pendingEligible);
    const pendingRanges = !waitingModel || pausedUntil > timers.now() ? [] : unanswered;
    const looking = target.lookups > 0 && unanswered.length > 0;
    // Nothing is on its way for these sentences, so nobody can call them good.
    const unasked = !waitingModel && !looking
      && (unanswered.some(({ start, end }) => end - start <= CHECK_BATCH_MAX_TEXT_LENGTH) || session.hasFailed(text));
    const heldBack = session.holdsBack(text);
    const aiWaits = session.waitsForPerson(text) || (unasked && !aiOff);
    // What a model will never be sent, so "All good" would lie if AI is on.
    // A saved answer counts as read: pending leaves answered sentences out,
    // and a fragment over the request length can never have entered a batch.
    // The limits themselves do not move; only the reason is named.
    const unreadByModel = !heldBack && !aiWaits && !waitingModel && !looking
      ? unreadByModelNote(text, session, target.settingsRevision) : null;
    const model = advice.review(
      text, session.results(text).map((result) => result.suggestion), dictionary,
    );
    const dismissed = dismissedFixes.size === 0 ? undefined
      : (fix: Suggestion) => dismissedFixes.has(dismissedFixKey(text, fix) ?? "");
    const projection = projectCheck(text, target.locals, model, pendingRanges, dismissed, dictionary);
    const args = completeAutoCheckArgs({
      token: target.token,
      generation: target.generation,
      text,
      localSuggestions: respectDictionary(target.locals, dictionary),
      suggestions: projection.suggestions,
      rows: projection.rows,
      fixableIds: projection.fixableIds.filter((id) => target.verified.has(id)),
      heldBack,
      aiWaits,
      // What the person can act on, or what they chose, is said first.
      notChecked: heldBack || aiWaits ? null : session.uncheckedNote(text)
        ?? (unasked && aiOff ? AI_OFF_NOTE : null)
        ?? (unreadByModel !== null && aiOff ? AI_OFF_NOTE : unreadByModel),
      skipped: notOwnUse(text).map(({ start, end }) => [start, end]),
      pendingRanges,
    }, nextPublishSequence());
    void call("complete_auto_check", { ...args, pending: args.pending || looking }).catch(() => undefined);
    updateDecisionsPolling(target);
  }

  async function askModel(target: Scope, text: string, batch: CheckBatch, cacheHits: number): Promise<ProofreadOutcome> {
    // knownEpoch travels on every batch; explicit retry authorizes its
    // exact scope by reason and never sends `fresh`. Only the first
    // batch of a Try again may ask the engine to retry a paused provider.
    const reason = target.retryProvider && target.modelReason === "retry" ? "user-retry" : target.modelReason;
    target.retryProvider = false;
    try {
      const answer = await call("proofread_auto_check", {
        token: target.token,
        generation: target.generation,
        text,
        batchText: batch.text,
        sentences: batch.sentences,
        // Numeric accounting only: the cause and how many of this text's
        // sentences were already answered in memory. The unfinished mark
        // under the cursor is computed by Rust from the captured field.
        reason,
        cacheHits,
        knownEpoch: target.epoch,
        // Another pause now ends the automatic retries: the reader then says
        // that the check did not finish.
        ...(session.isLastAttempt(batch, timers.now()) ? { lastAttempt: true } : {}),
      });
      return parseProofreadOutcome(answer);
    } catch {
      return { status: "failed" };
    }
  }

  async function askMemory(target: Scope, text: string, batch: CheckBatch, epoch: number): Promise<ProofreadOutcome> {
    try {
      const answer = await call("proofread_auto_check", {
        token: target.token,
        generation: target.generation,
        text,
        batchText: batch.text,
        sentences: batch.sentences,
        reason: "focus",
        cacheHits: 0,
        knownEpoch: epoch,
        memoryOnly: true,
      });
      return parseProofreadOutcome(answer);
    } catch {
      return { status: "failed" };
    }
  }

  /** Adopts a newer text epoch monotonically, dropping every answer from
   * the forgotten texts and any focus lookup already made. */
  function adoptEpoch(target: Scope, epoch: number): void {
    if (epoch <= target.epoch) return;
    target.epoch = epoch;
    target.authorized.clear();
    target.dueAt = null;
    stopTimer(target);
    target.cacheCounted = false;
    session.reset();
    checker.forget();
    memoryLookups.clear();
    if (scope && scope !== target && epoch > scope.epoch) {
      scope.epoch = epoch;
      scope.authorized.clear();
      scope.dueAt = null;
      stopTimer(scope);
      scope.cacheCounted = false;
    }
  }

  /** One memory-only lookup when a field gains focus: sentences without an
   * answer in this session, answered by the engine from memory and never
   * sent to a model. Once per field and text version. */
  async function lookupMemory(target: Scope, text: string): Promise<void> {
    if (disposed || target.text !== text) return;
    if (memoryLookups.get(target.token) === text) return;
    const cache = target.cacheCounted ? null : session.cacheSummary(text);
    const batch = session.takeMemory(text);
    if (!batch) {
      if (cache && cache.hits > 0 && cache.hits === cache.total) {
        target.cacheCounted = true;
        void call("note_auto_cache_hit", {
          token: target.token, generation: target.generation, hits: cache.hits,
        }).catch(() => undefined);
      }
      return;
    }
    memoryLookups.set(target.token, text);
    target.cacheCounted = true;
    const sentEpoch = target.epoch;
    target.lookups += 1;
    const outcome = await askMemory(target, text, batch, sentEpoch);
    target.lookups -= 1;
    if (disposed || target.generation !== generation) return;
    if (outcome.status === "ready") {
      if (sentEpoch !== target.epoch
        || (sentEpoch > 0 && (scope !== target || !target.attached || target.text !== text))
        || outcome.unknown === undefined
        || outcome.unknown.some((index) => index >= batch.sentences.length)) {
        session.defer(batch);
      } else {
        noteRevisions(target, outcome);
        session.complete(batch, outcome.suggestions, outcome.textHash, outcome.unknown, outcome.outdated);
      }
    } else if (outcome.status === "deferred") {
      session.defer(batch);
    } else {
      if (outcome.epoch !== undefined && outcome.epoch > target.epoch) adoptEpoch(target, outcome.epoch);
      session.defer(batch);
    }
    if (scope) publish(scope);
  }

  /** Sends what may leave, up to the shared number of requests at once. A
   * request on its way does not hold back the next sentence. `dueAt` stays set
   * while a request is out: its answer looks again for what is left to send. */
  function drain(target: Scope): void {
    while (scope === target && target.attached && target.text !== null && target.dueAt !== null &&
      !target.warmingModel && flying < MAX_CHECKS_IN_FLIGHT) {
      const now = timers.now();
      if (now < Math.max(target.dueAt, pausedUntil)) break;
      const text = target.text;
      // A batch that just answered must not inflate cache reuse in this capture.
      const cache = target.cacheCounted ? null : session.cacheSummary(text);
      const idle = now - target.editedAt;
      const retry = target.modelReason === "retry";
      const mayLeave = mayLeaveNow(text, target.caret, idle);
      const batch = session.take(text, (_sentence, _occurrence, position) => retry || mayLeave(position));
      if (!batch) {
        const pause = retry ? null : nextPause(text, target.caret, idle, session.pending(text));
        if (pause !== null) {
          target.dueAt = target.editedAt + pause;
          scheduleModel(target);
        } else if (target.flights.size === 0) {
          target.dueAt = null;
        }
        if (cache && cache.hits > 0 && cache.hits === cache.total) {
          target.cacheCounted = true;
          void call("note_auto_cache_hit", {
            token: target.token, generation: target.generation, hits: cache.hits,
          }).catch(() => undefined);
        }
        break;
      }
      target.cacheCounted = true;
      void ask(target, text, batch, cache?.hits ?? 0);
    }
    if (scope) publish(scope);
  }

  // An answer may outlive the field it came from. Only an unchanged session
  // can keep it, and publish matches its sentence text against the current field.
  async function ask(target: Scope, text: string, batch: CheckBatch, cacheHits: number): Promise<void> {
    const flight: Flight = { written: [] };
    const sentEpoch = target.epoch;
    const sentPauseEpoch = pauseEpoch;
    flying += 1;
    target.flights.add(flight);
    const outcome = await askModel(target, text, batch, cacheHits);
    flying -= 1;
    target.flights.delete(flight);
    if (disposed) return;
    const deferred = target.generation === generation && settle(target, text, batch, outcome, sentEpoch, flight.written, sentPauseEpoch);
    // Another field may have waited for the free place.
    if (scope && scope !== target) scheduleModel(scope);
    // A deferred check has its own timer, or none when nothing is asked again.
    if (scope === target && !deferred) drain(target);
    else if (scope) publish(scope);
  }

  /** Takes in one answer. True when the check was put off instead of answered. */
  function settle(
    target: Scope, text: string, batch: CheckBatch, outcome: ProofreadOutcome, sentEpoch: number, written: readonly LateWrite[], sentPauseEpoch: number,
  ): boolean {
    if (outcome.status === "ready") {
      aiOff = false;
      if (sentEpoch !== target.epoch || (sentEpoch > 0 && (scope !== target || !target.attached))) {
        session.defer(batch);
        return false;
      }
      // A successful answer proves the provider is back, but only lifts a
      // pause that was already known when this request left. A pause learned
      // after it left has a newer epoch and stays.
      if (sentPauseEpoch === pauseEpoch) {
        pausedUntil = 0;
        pauseEpoch += 1;
      }
      noteRevisions(target, outcome);
      // After a forget only sentences that are still in the field keep
      // their answer. The person may have typed on after them.
      session.complete(batch, outcome.suggestions, outcome.textHash,
        sentEpoch > 0 ? sentencesGone(batch, target.text ?? "", ...written.map(({ before }) => before)) : []);
      for (const { before, after, edits } of written) session.derive(before, after, edits);
      return false;
    }
    if (outcome.status === "deferred") {
      let mayRetry = false;
      if (outcome.retryAtMs !== undefined && sentPauseEpoch !== pauseEpoch) {
        // This pause was reported by a request that left before the pause
        // was cleared (a "Try again" or a context change). Release the
        // batch without parking again, and let whatever the clear armed
        // send now.
        session.defer(batch);
        if (scope?.dueAt !== null && scope?.dueAt !== undefined) scheduleModel(scope);
        return true;
      }
      if (outcome.retryAtMs !== undefined) {
        pausedUntil = Math.max(pausedUntil, outcome.retryAtMs);
        pauseEpoch += 1;
        mayRetry = session.deferForRetry(batch, outcome.retryAtMs, timers.now());
      } else {
        session.defer(batch);
      }
      // A limited resume waits for the provider's pause to end.
      // A newer edit may still have different sentences to check.
      if (scope && (mayRetry || scope !== target || scope.text !== text)) {
        if (scope.dueAt !== null) {
          scope.modelReason = "resume";
          scheduleModel(scope);
        }
      } else if (target.dueAt !== null) {
        // No retry hint or no attempts left: stop this timer.
        target.dueAt = null;
        stopTimer(target);
      }
      return true;
    }
    // A 409 carries the new epoch: adopt it monotonically, drop every
    // answer from the forgotten texts and wait for the next edit
    // instead of retrying the interrupted batch.
    if (outcome.epoch !== undefined && outcome.epoch > target.epoch) adoptEpoch(target, outcome.epoch);
    target.authorized.clear();
    aiOff = outcome.aiOff === true;
    session.fail(batch);
    return false;
  }

  function scheduleModel(target: Scope): void {
    stopTimer(target);
    if (!target.attached || target.dueAt === null) return;
    const delay = Math.max(0, Math.max(target.dueAt, pausedUntil) - timers.now());
    target.timer = timers.setTimer(() => {
      target.timer = null;
      publish(target);
      drain(target);
    }, delay);
  }

  function warmModel(target: Scope, text: string): void {
    if (!deps.modelLoading || aiOff || target.warmingModel ||
      timers.now() - target.warmedAt < WRITING_MODEL_WARM_TTL_MS || session.pending(text).length === 0) return;
    const epoch = target.epoch;
    const current = () => !disposed && scope === target && target.attached && target.epoch === epoch;
    target.warmingModel = true;
    void waitForWritingModel(deps.modelLoading, current).catch(() => undefined).finally(() => {
      target.warmingModel = false;
      target.warmedAt = timers.now();
      if (!disposed && scope === target && target.attached) scheduleModel(target);
    });
  }

  function resetSession(next: number): void {
    if (generation === next) return;
    if (scope) {
      stopTimer(scope);
      stopDecisionsTimer(scope);
    }
    scope = null;
    session.reset();
    checker.forget();
    memoryLookups.clear();
    dismissedFixes.clear();
    // A generation reset is a context boundary: a pause learned under the
    // old key or model must not hold this session, and answers already out
    // under it are fenced by the epoch bump. Rust re-teaches a pause that
    // still applies at its gate, without any request leaving.
    pausedUntil = 0;
    pauseEpoch += 1;
    generation = next;
  }

  /** The exact scope a deliberate retry authorizes: every occurrence of the
   * current text, with indices matching the sentences `take()` compares. */
  function authorizedOccurrences(text: string): AuthorizedSentence[] {
    const occurrences = new Map<string, number>();
    return splitSentences(text).map((sentence) => {
      const occurrence = occurrences.get(sentence.text) ?? 0;
      occurrences.set(sentence.text, occurrence + 1);
      return { sentence: sentence.text, occurrence };
    });
  }

  function adoptAuthorized(target: Scope, entries: readonly AuthorizedSentence[]): void {
    target.authorized = new Map<string, Set<number>>();
    for (const entry of entries) {
      const set = target.authorized.get(entry.sentence) ?? new Set<number>();
      set.add(entry.occurrence);
      target.authorized.set(entry.sentence, set);
    }
  }

  async function onLocalRequest(payload: unknown): Promise<void> {
    if (disposed) return;
    const request = parseLocalCheckRequest(payload);
    if (!request || !gate.admit(request.generation)) return;
    // Rust sends the request again when nobody confirms it.
    report({ state: "received", token: request.token, failing: checker.failing() });
    resetSession(request.generation);
    const isNewScope = !scope || scope.token !== request.token || scope.generation !== request.generation;
    const target = open(request.token, request.generation);
    const focused = isNewScope || !target.attached;
    const textChanged = target.text !== request.text;
    // An explicit origin from Rust wins: a text change in the same field
    // arrives after a detach, and guessing from `attached` would mislabel
    // it as a focus. Only an actual text change can arm a paid model check.
    const newGrant = (request.textEpoch ?? 0) > 0 && request.authorized?.some(
      ({ sentence, occurrence }) => !target.authorized.get(sentence)?.has(occurrence),
    );
    // A verified write-back (accept or undo) derives the changed sentences
    // from the applied edits: no model dispatch is armed for them, while the
    // local check below still runs for the new text.
    const epoch = request.textEpoch ?? 0;
    if (epoch > target.epoch) adoptEpoch(target, epoch);
    session.observe(String(request.token), request.text,
      request.applied ? "fix" : request.spoken === undefined ? undefined : { spoken: request.spoken });
    if (request.applied && epoch === target.epoch) session.derive(request.applied.before, request.text, request.applied.edits);
    const typing = !request.applied && (request.origin === "typing" ? textChanged || newGrant : request.origin === undefined && !focused && textChanged);
    const focus = !typing && (request.applied !== undefined || request.origin === "focus" || (request.origin === undefined && focused));
    // A typed text is still due when the person only came back to its field, or
    // when gloss wrote a fix into it: the pause goes on.
    const stillDue = focus && !isNewScope && target.dueAt !== null && (request.applied !== undefined || !textChanged);
    if (request.applied) for (const flight of target.flights) flight.written.push({ ...request.applied, after: request.text });
    if (focus && !stillDue) {
      target.modelReason = "focus";
      target.dueAt = null;
      stopTimer(target);
      target.cacheCounted = false;
    } else if (typing) {
      target.modelReason = "typing";
      target.cacheCounted = false;
    }
    // The epoch travels with every request: an advance drops every answer
    // from the forgotten texts, and the authorization set is always the
    // reader's current one for this field.
    adoptAuthorized(target, epoch === target.epoch ? request.authorized ?? [] : []);
    target.attached = true;
    target.ticket += 1;
    const ticket = target.ticket;
    target.caret = request.caret ?? null;
    if (textChanged) {
      target.retryProvider = false;
      target.text = request.text;
      target.locals = null;
      target.verified.clear();
      target.cacheCounted = false;
    }
    if (typing) {
      memoryLookups.delete(target.token);
      target.editedAt = timers.now() - request.elapsedMs;
      target.dueAt = target.editedAt + firstPause(request.text, target.caret);
      warmModel(target, request.text);
      scheduleModel(target);
    } else if (stillDue) {
      scheduleModel(target);
    } else if (focus) {
      stopTimer(target);
    }
    if (focus && !stillDue) void lookupMemory(target, request.text).catch(() => undefined);
    void readSettings(target).catch(() => undefined);
    void readDictionary().catch(() => undefined);
    if (target.locals === null || target.localFailed) {
      const locals = request.text.trim() === "" ? [] : await checker.check(request.text);
      // A newer request (or a reset) took over while the worker was busy.
      if (scope !== target || !target.attached || target.ticket !== ticket) return;
      target.localFailed = locals === null;
      target.locals = (locals ?? []).map((item) => completeThirdPersonNegativePair(request.text, item));
      const candidates = fixAllCandidates(request.text, target.locals);
      if (candidates.length >= 2) void verifyBulk(target, request.text, target.locals, candidates);
    }
    publish(target);
  }

  async function verifyBulk(target: Scope, text: string, locals: Suggestion[], candidates: Suggestion[]): Promise<void> {
    const verified = new Set<string>();
    for (const suggestion of candidates) {
      const safe = await verifyLocalFix(text, suggestion, locals, checker.verify);
      if (scope !== target || !target.attached || target.text !== text || target.locals !== locals) return;
      if (safe) verified.add(suggestion.id);
    }
    target.verified = verified;
    publish(target);
  }

  function onReset(payload: unknown): void {
    if (disposed || typeof payload !== "number" || !gate.reset(payload)) return;
    resetSession(payload);
  }

  // A soft detach: the field is no longer the one shown. Timers and the
  // shown state go; an answer already in flight still fills the session, and
  // a later request for the same field publishes it again.
  function onDetach(payload: unknown): void {
    const target = scope;
    if (disposed || typeof payload !== "number" || !target || target.token !== payload) return;
    stopTimer(target);
    stopDecisionsTimer(target);
    target.attached = false;
    target.retryProvider = false;
  }

  // A dismissed (or restored) correction decides whether the AI wording of
  // its sentence shows, so the rows are built again at once.
  function onDismissed(payload: unknown): void {
    const target = scope;
    const change = parseDismissedChange(payload);
    if (disposed || !target || !change || target.token !== change.token || target.text !== change.text) return;
    for (const fix of change.fixes) {
      const key = dismissedFixKey(change.text, fix);
      if (key === null) continue;
      if (change.restored) dismissedFixes.delete(key);
      else dismissedFixes.add(key);
    }
    publish(target);
  }

  const subscriptions = [
    listenSafely(CHECK_DISMISSED_EVENT, onDismissed),
    listenSafely(LOCAL_CHECK_EVENT, (payload) => {
      void onLocalRequest(payload);
    }),
    listenSafely(CHECK_RESET_EVENT, onReset),
    listenSafely(CHECK_DETACH_EVENT, onDetach),
    listenSafely(CHECK_RELEASE_EVENT, (token) => {
      if (scope?.attached && scope.token === token && scope.text !== null) session.letThrough(scope.text);
    }),
    listenSafely(CHECK_RETRY_EVENT, (payload) => {
      const intent = typeof payload === "object" && payload !== null
        ? payload as { token?: number; retryProvider?: boolean } : { token: payload, retryProvider: false };
      if (scope?.attached && scope.token === intent.token && scope.text !== null) {
        scope.retryProvider = intent.retryProvider === true;
        // A deliberate retry of this exact scope: it re-authorizes the
        // scope's sentences and sends only the unanswered ones immediately,
        // without `fresh` and without the unfinished-sentence hold. The
        // reader enforces its own epoch and authorization again.
        session.retryFailed(scope.text);
        adoptAuthorized(scope, authorizedOccurrences(scope.text));
        // "Try again" is a deliberate, real request: lift the provider
        // pause here (Rust lifts its own copy before asking us) and fence
        // pause answers from requests that left before the press.
        pausedUntil = 0;
        pauseEpoch += 1;
        scope.modelReason = "retry";
        scope.dueAt = timers.now();
        scheduleModel(scope);
      }
    }),
  ];

  function listenSafely(event: string, handler: (payload: unknown) => void): Promise<(() => void) | undefined> {
    try {
      return deps.listen<unknown>(event, handler).then((stop) => stop, () => undefined);
    } catch {
      return Promise.resolve(undefined);
    }
  }

  return {
    /** The learner's words, just changed on this Mac. */
    setDictionary,
    /** The languages were just changed in this window. */
    settingsChanged() {
      settingsReadAt = null;
      if (scope) void readSettings(scope, true).catch(() => undefined);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (scope) {
        stopTimer(scope);
        stopDecisionsTimer(scope);
      }
      scope = null;
      session.reset();
      memoryLookups.clear();
      checker.dispose();
      for (const subscription of subscriptions) void subscription.then((stop) => stop?.());
    },
  };
}
