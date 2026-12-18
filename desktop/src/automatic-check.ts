// The Mac settings webview's automatic check. The webview runs the offline
// Harper check in a Web Worker, asks the proofreader for sentences through
// Rust, and publishes one projection of the text back to Rust, which keeps
// text capture, positions and drawing. The decisions (which sentences go to
// the model and when, merge, rows, Fix all) come from the shared check
// pipeline. Platform calls are arguments, so tests run the same entry on the
// exact payloads Rust sends.
import type { Suggestion } from "../../src/shared/contracts";
import {
  CHECK_PAUSE_MS,
  UNFINISHED_PAUSE_MS,
  SentenceCheckSession,
  buildCheckRows,
  fixAllCandidates,
  mergeCheckSuggestions,
  sentenceReady,
  type CheckBatch,
  type CheckRow,
  type CheckSuggestion,
} from "../../src/shared/writing/check-pipeline";
import type { SentenceRange } from "../../src/shared/writing/types";
import { splitSentences, type Sentence } from "../../src/shared/writing/text";
import { completeThirdPersonNegativePair, verifyLocalFix } from "../../src/shared/writing/local-fixes";

export const LOCAL_CHECK_EVENT = "automatic-local-check";
export const CHECK_RESET_EVENT = "automatic-check-reset";
export const CHECK_DETACH_EVENT = "automatic-check-detach";
export const CHECK_RETRY_EVENT = "automatic-check-retry";

/** One local check request. `generation` is the field session; `elapsedMs`
 * is how long the text had been settled when Rust sent the request.
 * `textEpoch` is the server text epoch Rust synced for this origin (0 while
 * unknown or nothing forgotten); `authorized` carries the authorized occurrences
 * of this field for that epoch: exact normalized sentences with their index among
 * the identical sentences of the field. Both are absent on older readers, which
 * means the epoch-zero path. */
export type AuthorizedSentence = { sentence: string; occurrence: number };
export type CheckOrigin = "focus" | "typing";

export type LocalCheckRequest = {
  token: number;
  generation: number;
  text: string;
  elapsedMs: number;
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
  const { token, generation, text, elapsedMs, caret, textEpoch, authorized, origin } = request;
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
  return {
    token: token as number,
    generation: generation as number,
    text,
    elapsedMs,
    ...(origin === undefined ? {} : { origin: origin as CheckOrigin }),
    ...(caret === undefined ? {} : { caret }),
    ...(textEpoch === undefined ? {} : { textEpoch: textEpoch as number }),
    ...(authorized === undefined ? {} : { authorized: authorized as AuthorizedSentence[] }),
  };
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
  onmessage: ((event: { data: { id: number; suggestions: Suggestion[]; ok?: boolean } }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};

export type LocalChecker = {
  /** Harper findings for `text`. Resolves with [] when the worker cannot
   * answer, so the caller always has something to publish. */
  check(text: string): Promise<Suggestion[]>;
  verify(text: string): Promise<Suggestion[] | null>;
  /** Stops the worker and releases every waiting check with []. */
  dispose(): void;
};

/** Runs the offline check in one worker that is started on first use. A
 * worker error stops it, releases every waiting check and starts a new one
 * for the next request. */
export function createLocalChecker(createWorker: () => CheckWorker): LocalChecker {
  let worker: CheckWorker | null = null;
  let nextId = 0;
  const waiting = new Map<number, (suggestions: Suggestion[] | null) => void>();

  function releaseAll(): void {
    const released = [...waiting.values()];
    waiting.clear();
    for (const release of released) release(null);
  }

  function start(): CheckWorker {
    if (worker) return worker;
    const started = createWorker();
    started.onmessage = (event) => {
      const release = waiting.get(event.data.id);
      waiting.delete(event.data.id);
      release?.(event.data.ok !== false && Array.isArray(event.data.suggestions) ? event.data.suggestions : null);
    };
    started.onerror = () => {
      if (worker !== started) return;
      worker = null;
      started.terminate();
      releaseAll();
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
        resolve(null);
        return;
      }
      nextId += 1;
      const id = nextId;
      waiting.set(id, resolve);
      try {
        target.postMessage({ id, text });
      } catch {
        waiting.delete(id);
        resolve(null);
      }
    });
  }

  return {
    async check(text) {
      return await verify(text) ?? [];
    },
    verify,
    dispose() {
      const stopping = worker;
      worker = null;
      stopping?.terminate();
      releaseAll();
    },
  };
}

export type ProofreadOutcome =
  | { status: "ready"; suggestions: Suggestion[]; textHash: string; unknown?: number[] }
  | { status: "deferred"; retryAtMs?: number }
  | { status: "failed"; epoch?: number };

/** Reads the answer of `proofread_auto_check`. Anything that is not one of
 * the three shapes counts as a failure. A failure may carry the server text
 * epoch learned from a 409: the scope then drops its session answers and
 * waits for a fresh qualifying action. */
export function parseProofreadOutcome(value: unknown): ProofreadOutcome {
  if (typeof value !== "object" || value === null) return { status: "failed" };
  const answer = value as Record<string, unknown>;
  if (answer.status === "ready") {
    if (!Array.isArray(answer.suggestions) || typeof answer.textHash !== "string") return { status: "failed" };
    const unknown = answer.unknown;
    if (unknown !== undefined
      && (!Array.isArray(unknown) || unknown.some((index) => !Number.isSafeInteger(index) || (index as number) < 0))) {
      return { status: "failed" };
    }
    return {
      status: "ready",
      suggestions: answer.suggestions as Suggestion[],
      textHash: answer.textHash,
      ...(unknown === undefined ? {} : { unknown: unknown as number[] }),
    };
  }
  if (answer.status === "deferred") {
    return typeof answer.retryAtMs === "number" && Number.isFinite(answer.retryAtMs)
      ? { status: "deferred", retryAtMs: answer.retryAtMs }
      : { status: "deferred" };
  }
  const epoch = (answer as { epoch?: unknown }).epoch;
  return epoch === undefined || (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0)
    ? { status: "failed", ...(epoch === undefined ? {} : { epoch }) }
    : { status: "failed" };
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
): CheckProjection {
  const merged = mergeCheckSuggestions(text, locals, model);
  const rows = buildCheckRows(text, merged);
  const checkingIds = new Set<string>();
  for (const row of rows) {
    const waiting = row.suggestion.source === "ai" && row.suggestion.origin !== "learning"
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
};

const browserTimers: CheckTimers = {
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

type ModelRequestReason = "typing" | "focus" | "retry" | "resume";

type Scope = {
  token: number;
  generation: number;
  text: string | null;
  locals: Suggestion[] | null;
  verified: Set<string>;
  ticket: number;
  // False after a soft detach: no new model request, nothing published.
  attached: boolean;
  busy: boolean;
  askingModel: boolean;
  // Null when no paid model check is armed: focus and refocus never set it.
  dueAt: number | null;
  editedAt: number;
  caret: number | null;
  timer: unknown;
  modelReason: ModelRequestReason;
  cacheCounted: boolean;
  // The server text epoch of the last local request (0 while unknown or
  // nothing forgotten), and the authorized occurrences for it: exact
  // sentences mapped to their indices among the identical sentences.
  epoch: number;
  authorized: Map<string, Set<number>>;
};

/** Starts the Mac check in the settings webview. Returns a handle whose
 * dispose stops the worker and the listeners. */
export function startAutomaticCheck(deps: AutomaticCheckDeps): { dispose(): void } {
  const timers: CheckTimers = { ...browserTimers, ...deps.timers };
  const gate = createGenerationGate();
  const checker = createLocalChecker(deps.createWorker);
  const session = new SentenceCheckSession();
  // Focus memory lookups already made for a field token and text version.
  // Cleared on a generation reset or a text-epoch advance.
  const memoryLookups = new Map<number, string>();
  let generation = -1;
  let pausedUntil = 0;
  let scope: Scope | null = null;
  let disposed = false;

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

  function open(token: number, generation: number): Scope {
    if (scope && scope.token === token && scope.generation === generation) return scope;
    if (scope) stopTimer(scope);
    scope = {
      token,
      generation,
      text: null,
      locals: null,
      verified: new Set(),
      ticket: 0,
      attached: true,
      busy: false,
      askingModel: false,
      dueAt: null,
      editedAt: 0,
      caret: null,
      timer: null,
      modelReason: "focus",
      cacheCounted: false,
      epoch: 0,
      authorized: new Map(),
    };
    return scope;
  }

  // Publishes only when the scope is still current, attached, and its local
  // check has finished for the latest text: merged rows are never built from
  // a model answer alone.
  function publish(target: Scope): void {
    if (scope !== target || !target.attached || target.text === null || target.locals === null) return;
    const text = target.text;
    // At a positive epoch unauthorized sentences wait for an explicit
    // check: they must not read as "checking" meanwhile. Only sentences a
    // paid model check can send count as waiting; focus never marks rows
    // checking.
    const eligible = eligibleFor(target, text);
    const waitingModel = target.dueAt !== null || target.askingModel;
    const pendingEligible = (position: Sentence): boolean =>
      sentenceReady(position, null, 0) && (!eligible || eligible(position));
    const pendingRanges = !waitingModel || pausedUntil > timers.now()
      ? []
      : session.pending(text, pendingEligible);
    const projection = projectCheck(
      text,
      target.locals,
      session.results(text, eligible ?? (() => true)).map((result) => result.suggestion),
      pendingRanges,
    );
    const args = completeAutoCheckArgs({
      token: target.token,
      generation: target.generation,
      text,
      localSuggestions: target.locals,
      suggestions: projection.suggestions,
      rows: projection.rows,
      fixableIds: projection.fixableIds.filter((id) => target.verified.has(id)),
      pendingRanges,
    }, nextPublishSequence());
    void call("complete_auto_check", { ...args }).catch(() => undefined);
  }

  async function askModel(target: Scope, text: string, batch: CheckBatch, cacheHits: number): Promise<ProofreadOutcome> {
    // knownEpoch travels on every batch; explicit retry authorizes its
    // exact scope by reason and never sends `fresh`.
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
        reason: target.modelReason,
        cacheHits,
        knownEpoch: target.epoch,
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

  /** How many identical sentences come before this position: the occurrence
   * index Rust authorizes on. Counts every split sentence, like the reader. */
  function occurrenceIndex(text: string, sentence: string, beforeStart: number): number {
    let occurrence = 0;
    for (const position of splitSentences(text)) {
      if (position.start >= beforeStart) break;
      if (position.text === sentence) occurrence += 1;
    }
    return occurrence;
  }

  /** The occurrences this scope may send on an ambient trigger: everything
   * at epoch zero; past a forget, only exact occurrences a fresh action
   * authorized. An unapproved twin in the same field stays home. */
  function allowedFor(target: Scope): ((sentence: string, occurrence: number) => boolean) | undefined {
    if (target.epoch <= 0) return undefined;
    return (sentence, occurrence) => target.authorized.get(sentence)?.has(occurrence) ?? false;
  }

  /** Eligibility for the shared core's position-based filters: same rule,
   * with the occurrence mapped from the position. */
  function eligibleFor(target: Scope, text: string): ((position: { text: string; start: number }) => boolean) | undefined {
    const allowed = allowedFor(target);
    if (!allowed) return undefined;
    return (position) => allowed(position.text, occurrenceIndex(text, position.text, position.start));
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
    const batch = session.takeMemory(text, allowedFor(target));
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
    const outcome = await askMemory(target, text, batch, sentEpoch);
    if (disposed || target.generation !== generation) return;
    if (outcome.status === "ready") {
      if (sentEpoch !== target.epoch
        || (sentEpoch > 0 && (scope !== target || !target.attached || target.text !== text))
        || outcome.unknown === undefined
        || outcome.unknown.some((index) => index >= batch.sentences.length)) {
        session.defer(batch);
      } else {
        session.complete(batch, outcome.suggestions, outcome.textHash, outcome.unknown);
      }
    } else if (outcome.status === "deferred") {
      session.defer(batch);
    } else {
      if (outcome.epoch !== undefined && outcome.epoch > target.epoch) adoptEpoch(target, outcome.epoch);
      session.defer(batch);
    }
    if (scope) publish(scope);
  }

  /** Whether an allowed pending sentence is only waiting for the unfinished
   * caret pause and will be ready at `UNFINISHED_PAUSE_MS`. */
  function hasWaitingUnfinished(target: Scope, text: string, idle: number): boolean {
    const pending = session.pending(text, eligibleFor(target, text));
    if (pending.length === 0) return false;
    const waiting = new Set(pending.map((range) => `${range.start}:${range.end}`));
    return splitSentences(text).some((position) =>
      waiting.has(`${position.start}:${position.end}`)
      && sentenceReady(position, target.caret, UNFINISHED_PAUSE_MS)
      && !sentenceReady(position, target.caret, idle));
  }

  // An answer may outlive the field it came from. Only an unchanged session
  // can keep it, and publish matches its sentence text against the current field.
  async function drain(target: Scope): Promise<void> {
    if (target.busy || target.dueAt === null) return;
    target.busy = true;
    try {
      while (scope === target && target.attached && target.text !== null && target.dueAt !== null) {
        if (timers.now() < Math.max(target.dueAt, pausedUntil)) break;
        const now = timers.now();
        const text = target.text;
        // A batch that just answered must not inflate cache reuse in this capture.
        const cache = target.cacheCounted ? null : session.cacheSummary(text);
        const allowed = allowedFor(target);
        const idle = now - target.editedAt;
        const retry = target.modelReason === "retry";
        const batch = session.take(text, (sentence, occurrence, position) =>
          (!allowed || allowed(sentence, occurrence)) &&
          (retry || sentenceReady(position, target.caret, idle)));
        if (!batch) {
          // The only second send in one typing pause is the unfinished caret
          // sentence reaching UNFINISHED_PAUSE_MS; otherwise the paid check
          // is done and only rows a model can send stay pending.
          if (!retry && idle < UNFINISHED_PAUSE_MS && hasWaitingUnfinished(target, text, idle)) {
            target.dueAt = target.editedAt + UNFINISHED_PAUSE_MS;
            scheduleModel(target);
          } else {
            target.dueAt = null;
          }
          if (cache && cache.hits > 0 && cache.hits === cache.total) {
            target.cacheCounted = true;
            void call("note_auto_cache_hit", {
              token: target.token, generation: target.generation, hits: cache.hits,
            }).catch(() => undefined);
          }
          return;
        }
        target.cacheCounted = true;
        const sentEpoch = target.epoch;
        target.askingModel = true;
        const outcome = await askModel(target, text, batch, cache?.hits ?? 0);
        target.askingModel = false;
        if (disposed || target.generation !== generation) return;
        if (outcome.status === "ready") {
          if (sentEpoch !== target.epoch || (sentEpoch > 0 && (scope !== target || !target.attached || target.text !== text))) {
            session.defer(batch);
          } else {
            session.complete(batch, outcome.suggestions, outcome.textHash);
          }
        } else if (outcome.status === "deferred") {
          session.defer(batch);
          if (outcome.retryAtMs !== undefined) pausedUntil = Math.max(pausedUntil, outcome.retryAtMs);
          // The pause asked us to wait: the next attempt resumes, it does
          // not repeat the typing that filled the batch.
          if (scope && (outcome.retryAtMs !== undefined || scope.text !== text)) {
            if (scope.dueAt !== null) {
              scope.modelReason = "resume";
              scheduleModel(scope);
            }
          } else if (target.dueAt !== null) {
            // No retry hint: no paid check remains armed.
            target.dueAt = null;
            stopTimer(target);
          }
          return;
        } else {
          // A 409 carries the new epoch: adopt it monotonically, drop every
          // answer from the forgotten texts and wait for a fresh qualifying
          // action instead of retrying the interrupted batch.
          if (outcome.epoch !== undefined && outcome.epoch > target.epoch) {
            adoptEpoch(target, outcome.epoch);
          }
          target.authorized.clear();
          session.fail(batch);
        }
        if (scope && scope !== target) scheduleModel(scope);
      }
    } finally {
      target.busy = false;
      if (scope) publish(scope);
    }
  }

  function scheduleModel(target: Scope): void {
    stopTimer(target);
    if (!target.attached || target.dueAt === null) return;
    const delay = Math.max(0, Math.max(target.dueAt, pausedUntil) - timers.now());
    target.timer = timers.setTimer(() => {
      target.timer = null;
      publish(target);
      void drain(target);
    }, delay);
  }

  function resetSession(next: number): void {
    if (generation === next) return;
    if (scope) stopTimer(scope);
    scope = null;
    session.reset();
    memoryLookups.clear();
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
    const typing = request.origin === "typing" ? textChanged || newGrant : request.origin === undefined && !focused && textChanged;
    const focus = !typing && (request.origin === "focus" || (request.origin === undefined && focused));
    if (focus) {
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
    const epoch = request.textEpoch ?? 0;
    if (epoch > target.epoch) adoptEpoch(target, epoch);
    adoptAuthorized(target, epoch === target.epoch ? request.authorized ?? [] : []);
    target.attached = true;
    target.ticket += 1;
    const ticket = target.ticket;
    target.caret = request.caret ?? null;
    if (textChanged) {
      target.text = request.text;
      target.locals = null;
      target.verified.clear();
      target.cacheCounted = false;
    }
    if (typing) {
      memoryLookups.delete(target.token);
      target.editedAt = timers.now() - request.elapsedMs;
      target.dueAt = target.editedAt + CHECK_PAUSE_MS;
      scheduleModel(target);
    } else if (focus) {
      stopTimer(target);
    }
    if (focus) void lookupMemory(target, request.text).catch(() => undefined);
    if (target.locals === null) {
      const locals = request.text.trim() === "" ? [] : await checker.check(request.text);
      // A newer request (or a reset) took over while the worker was busy.
      if (scope !== target || !target.attached || target.ticket !== ticket) return;
      target.locals = locals.map((item) => completeThirdPersonNegativePair(request.text, item));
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
    target.attached = false;
  }

  const subscriptions = [
    listenSafely(LOCAL_CHECK_EVENT, (payload) => {
      void onLocalRequest(payload);
    }),
    listenSafely(CHECK_RESET_EVENT, onReset),
    listenSafely(CHECK_DETACH_EVENT, onDetach),
    listenSafely(CHECK_RETRY_EVENT, (token) => {
      if (scope?.attached && scope.token === token && scope.text !== null) {
        // A deliberate retry of this exact scope: it re-authorizes the
        // scope's sentences and sends only the unanswered ones immediately,
        // without `fresh` and without the unfinished-sentence hold. The
        // reader enforces its own epoch and authorization again.
        session.retryFailed(scope.text);
        adoptAuthorized(scope, authorizedOccurrences(scope.text));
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
    dispose() {
      if (disposed) return;
      disposed = true;
      if (scope) stopTimer(scope);
      scope = null;
      session.reset();
      memoryLookups.clear();
      checker.dispose();
      for (const subscription of subscriptions) void subscription.then((stop) => stop?.());
    },
  };
}
