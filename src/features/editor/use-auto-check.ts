"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  SentenceCheckSession,
  CHECK_PAUSE_MS,
  UNFINISHED_PAUSE_MS,
  sentenceReady,
  type CheckBatch,
} from "@/shared/writing/check-pipeline";
import type { TextChange } from "@/shared/writing/large-text";
import { splitSentences, type Sentence } from "@/shared/writing/text";

/** Sentence texts touched by ranges in `text`, for seeding the session after an accepted fix. */
export function sentencesTouchedBy(text: string, ranges: Array<{ start: number; end: number }>): string[] {
  return splitSentences(text)
    .filter((s) => ranges.some((r) => r.start === r.end
      // An empty replacement (a deletion) touches the sentence holding the
      // point; strict overlap would miss a deletion at the sentence start.
      ? r.start >= s.start && r.start <= s.end
      : s.start < r.end && r.start < s.end))
    .map((s) => s.text);
}
import type { Suggestion } from "@/shared/contracts";

export type AutoSendOutcome =
  | {
      ok: true; suggestions: Suggestion[]; checksLeft?: number; unknown?: number[];
      textEpoch?: number; decisionsRevision?: number; settingsRevision?: string;
    }
  | { ok: false; reason: "quota" | "unavailable" | "failed" };

export type AutoCheckSender = (batch: CheckBatch) => Promise<AutoSendOutcome>;

export type CheckMemoryStateAnswer = { textEpoch: number; decisionsRevision: number; settingsRevision?: string };
export type CheckMemoryDismissedAnswer = CheckMemoryStateAnswer & { keys: string[] };

/** Check-memory wiring supplied by the session owner (auth, epoch fence and
 * currency checks live there; each method resolves null/false when stale). */
export type CheckMemoryHooks = {
  knownEpoch: () => number;
  getState: () => Promise<CheckMemoryStateAnswer | null>;
  getDismissed: (since: number) => Promise<CheckMemoryDismissedAnswer | null>;
  postDismissed: (decisionKey: string) => Promise<unknown>;
  postApplied: (
    before: string,
    edits: Array<{ start: number; end: number; replacement: string }>,
    settingsRevision?: string,
  ) => Promise<unknown>;
  /** A higher text epoch arrived via state: the owner clears through its
   * privacy gate; the hook drops its session answers too. */
  onEpochConflict: (epoch: number) => void;
};

/** How often the visible editor re-reads the check-memory state while it
 * shows model fixes. */
export const CHECK_MEMORY_POLL_MS = 10_000;

export type AutoCheckOptions = {
  enabled: boolean;
  getText: () => string;
  getCaret: () => number | null;
  send: AutoCheckSender;
  onSuggestions: (text: string, suggestions: Suggestion[], remoteIds?: Map<string, string>) => void;
  onChecksLeft?: (n: number | undefined) => void;
  onFailure?: (reason: "quota" | "unavailable" | "failed") => void;
  resolveAllowed?: (text: string) => Promise<Set<string>>;
  /** Cache-only sender for memory lookups after a settings change. */
  sendMemory?: AutoCheckSender;
  checkMemory?: CheckMemoryHooks;
  /** The revision the session was opened with; it names the languages to check. */
  settingsRevision?: string;
};

export type AutoCheck = {
  /** Takes in every version of the text, whoever changed it. A large text that
   * was not typed then waits for checkNow or checkSelection. */
  observe: (text: string, change?: TextChange) => void;
  arm: () => void;
  checkNow: () => Promise<boolean>;
  checkSelection: (start: number, end: number) => Promise<boolean>;
  disarm: () => void;
  recordChecked: (text: string, sentences: string[]) => void;
  /** Derives session answers for `after` from `before` after applied edits,
   * and reports each previously checked touched sentence to the server. */
  recordApplied: (
    before: string,
    after: string,
    edits: Array<{ start: number; end: number; replacement: string }>,
  ) => boolean;
  /** Hides a fix by decision key session-wide and remembers it server-side. */
  dismiss: (decisionKey: string) => void;
  checking: boolean;
  /** The latest settings revision the server told; it names the languages to check. */
  settingsRevision?: string;
  reset: () => void;
};

// The editor has one text field.
const EDITOR_FIELD = "editor";

type Dispatch = (idleMs: number, force?: boolean) => Promise<boolean>;
type AppliedFix = { before: string; after: string; edits: Array<{ start: number; end: number; replacement: string }> };
type Pending = { idleMs: number; force: boolean; range: { start: number; end: number } | null };

/**
 * Sends changed sentences to the cloud checker after a typing pause, keeping
 * each sentence's answer in a session cache so an unchanged sentence is never
 * sent twice. `arm` is called on every text change; the two pauses let finished
 * sentences go out sooner than an unfinished sentence under the caret.
 */
export function useAutoCheck(options: AutoCheckOptions): AutoCheck {
  const optionsRef = useRef(options);
  const [session] = useState(() => new SentenceCheckSession());
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const runningRef = useRef(false);
  const pendingRef = useRef<Pending | null>(null);
  // Fixes written while a request is out: its answer is moved through them, so
  // the corrected sentence needs no request of its own.
  const writtenRef = useRef<AppliedFix[]>([]);
  const lastInputAtRef = useRef(0);
  const rangeRef = useRef<{ start: number; end: number } | null>(null);
  const epochRef = useRef(0);
  const decisionsRevisionRef = useRef<number | null>(null);
  const seenDecisionsRevisionRef = useRef<number | null>(null);
  const settingsRevisionRef = useRef<string | null>(null);
  const lastStateReadAtRef = useRef<number | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollBusyRef = useRef(false);
  const [checking, setChecking] = useState(false);
  // A revision from an answer counts until the session itself brings a newer one.
  const sessionRevision = options.settingsRevision;
  const [noted, setNoted] = useState<{ revision: string; since: string | undefined } | null>(null);
  const dispatchRef = useRef<Dispatch>(async () => false);

  useEffect(() => {
    optionsRef.current = options;
  });

  const clearTimers = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current = [];
  }, []);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
  }, []);

  const emitResults = useCallback((forText?: string) => {
    const opts = optionsRef.current;
    const text = forText ?? opts.getText();
    if (!text) return;
    const results = session.results(text);
    opts.onSuggestions(text, results.map((r) => r.suggestion), new Map(results.map((r) => [r.suggestion.id, r.remoteId])));
  }, [session]);

  const showsModelFixes = useCallback((): boolean => {
    const text = optionsRef.current.getText();
    if (!text) return false;
    return session.results(text).some((result) => result.suggestion.source === "ai");
  }, [session]);

  /** Adopts revisions from a proofread reply or a state read. Returns true
   * when the settings revision changed (session answers were dropped,
   * dismissals kept). A higher epoch clears everything through the owner's
   * privacy gate. */
  const noteRevisions = useCallback((answer: {
    textEpoch?: number; decisionsRevision?: number; settingsRevision?: string;
  }): boolean => {
    const hooks = optionsRef.current.checkMemory;
    let settingsChanged = false;
    if (answer.textEpoch !== undefined && hooks && answer.textEpoch > hooks.knownEpoch()) {
      hooks.onEpochConflict(answer.textEpoch);
      session.reset();
      decisionsRevisionRef.current = null;
      seenDecisionsRevisionRef.current = null;
      settingsRevisionRef.current = null;
      lastStateReadAtRef.current = null;
      epochRef.current += 1;
      return false;
    }
    if (answer.decisionsRevision !== undefined) {
      // Baseline only: a newer reply revision is seen, not applied, until
      // the poll has fetched the dismissed keys behind it.
      if (decisionsRevisionRef.current === null) decisionsRevisionRef.current = answer.decisionsRevision;
      seenDecisionsRevisionRef.current = Math.max(seenDecisionsRevisionRef.current ?? 0, answer.decisionsRevision);
      lastStateReadAtRef.current = Date.now();
    }
    if (answer.settingsRevision !== undefined) {
      if (settingsRevisionRef.current !== null && settingsRevisionRef.current !== answer.settingsRevision) {
        settingsChanged = true;
        session.reset({ keepDismissals: true });
      }
      settingsRevisionRef.current = answer.settingsRevision;
      session.applySettings(answer.settingsRevision);
    }
    return settingsChanged;
  }, [session]);

  const noteAnswer = useCallback((answer: Parameters<typeof noteRevisions>[0]): boolean => {
    const changed = noteRevisions(answer);
    if (answer.settingsRevision !== undefined) setNoted({ revision: answer.settingsRevision, since: optionsRef.current.settingsRevision });
    return changed;
  }, [noteRevisions]);

  const lookupMemoryNow = useCallback(async (): Promise<void> => {
    const opts = optionsRef.current;
    if (!opts.enabled || !opts.sendMemory) return;
    const text = opts.getText();
    if (!text) return;
    const batch = session.takeMemory(text);
    if (!batch) return;
    let outcome: AutoSendOutcome;
    try {
      outcome = await opts.sendMemory(batch);
    } catch {
      session.defer(batch);
      return;
    }
    if (!outcome.ok) {
      session.defer(batch);
      return;
    }
    noteAnswer(outcome);
    session.complete(batch, outcome.suggestions, undefined, outcome.unknown ?? []);
    emitResults();
  }, [emitResults, noteAnswer, session]);

  useEffect(() => {
    if (sessionRevision !== undefined && noteRevisions({ settingsRevision: sessionRevision })) void lookupMemoryNow();
  }, [lookupMemoryNow, noteRevisions, sessionRevision]);

  const pollState = useCallback(async (returned = false): Promise<void> => {
    const hooks = optionsRef.current.checkMemory;
    if (!hooks || pollBusyRef.current || !optionsRef.current.enabled) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    // Coming back to the page reads the state even without fixes: the
    // languages may have changed in Settings meanwhile.
    if (!returned && !showsModelFixes()) return;
    pollBusyRef.current = true;
    lastStateReadAtRef.current = Date.now();
    const epochAtStart = hooks.knownEpoch();
    try {
      const state = await hooks.getState();
      // A forget during the read discards the late answer entirely.
      if (!state || hooks.knownEpoch() !== epochAtStart) return;
      const knownBefore = decisionsRevisionRef.current ?? 0;
      const settingsChanged = noteAnswer(state);
      if (hooks.knownEpoch() !== epochAtStart) return;
      const wanted = Math.max(state.decisionsRevision, seenDecisionsRevisionRef.current ?? 0);
      if (wanted > knownBefore) {
        const dismissed = await hooks.getDismissed(knownBefore);
        if (!dismissed || hooks.knownEpoch() !== epochAtStart || !optionsRef.current.enabled) return;
        session.applyDismissed(dismissed.keys);
        decisionsRevisionRef.current = dismissed.decisionsRevision;
        seenDecisionsRevisionRef.current = Math.max(seenDecisionsRevisionRef.current ?? 0, dismissed.decisionsRevision);
        noteAnswer({ settingsRevision: dismissed.settingsRevision });
      }
      // On a failed dismissed read the applied revision stays put, so the
      // next poll retries the same since instead of skipping keys.
      emitResults();
      if (settingsChanged) await lookupMemoryNow();
    } catch {
      // Polling is best effort; the next interval retries.
    } finally {
      pollBusyRef.current = false;
    }
  }, [emitResults, lookupMemoryNow, noteAnswer, session, showsModelFixes]);

  /** Arms the next state read one interval after the last one, while the
   * visible document shows model fixes; stops as soon as none are shown. */
  const updatePolling = useCallback(() => {
    if (!optionsRef.current.checkMemory || !optionsRef.current.enabled || !showsModelFixes()) {
      stopPolling();
      return;
    }
    if (pollTimerRef.current !== null) return;
    const pending = seenDecisionsRevisionRef.current !== null
      && seenDecisionsRevisionRef.current > (decisionsRevisionRef.current ?? 0);
    const last = lastStateReadAtRef.current;
    const delay = last === null ? 0 : pending
      ? Math.max(0, last + 1000 - Date.now())
      : Math.max(0, last + CHECK_MEMORY_POLL_MS - Date.now());
    pollTimerRef.current = setTimeout(() => {
      pollTimerRef.current = null;
      void pollState().finally(updatePolling);
    }, delay);
  }, [pollState, showsModelFixes, stopPolling]);

  const dispatch: Dispatch = async (idleMs, force = false) => {
    const current = optionsRef.current;
    if (!current.enabled) return false;
    if (!current.getText()) return false;
    if (runningRef.current) {
      pendingRef.current = { idleMs, force, range: rangeRef.current };
      return false;
    }
    runningRef.current = true;
    setChecking(true);
    let anySent = false;
    try {
      let nextIdleMs = idleMs;
      let nextForce = force;
      for (;;) {
        const epoch = epochRef.current;
        const opts = optionsRef.current;
        if (!opts.enabled) break;
        let nowText = opts.getText();
        if (!nowText) break;
        if (!nextForce && nextIdleMs > 0) {
          for (;;) {
            const waitMs = nextIdleMs - (Date.now() - lastInputAtRef.current);
            if (waitMs <= 0) break;
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            if (!optionsRef.current.enabled) break;
            const fresh = optionsRef.current.getText();
            if (fresh !== nowText) { nowText = fresh; if (!nowText) break; continue; }
            break;
          }
          if (!optionsRef.current.enabled || !nowText || epochRef.current !== epoch) break;
        }
        const allowed = opts.resolveAllowed ? await opts.resolveAllowed(nowText) : null;
        if (epochRef.current !== epoch) break;
        if (opts.getText() !== nowText) continue;
        const predicate = (_sentence: string, _occurrence: number, position: Sentence) => {
          if (allowed && !allowed.has(`${position.start}:${position.end}`)) return false;
          const range = rangeRef.current;
          if (range && (position.start < range.start || position.end > range.end)) return false;
          if (range && position.text.trim().split(/\s+/).filter(Boolean).length < 3) return false;
          if (nextForce) return true;
          return sentenceReady(position, opts.getCaret(), nextIdleMs, nowText);
        };
        let batch = session.take(nowText, predicate);
        while (batch) {
          anySent = true;
          const written: AppliedFix[] = writtenRef.current = [];
          let outcome: AutoSendOutcome;
          try {
            outcome = await opts.send(batch);
          } catch {
            outcome = { ok: false, reason: "failed" };
          }
          if (outcome.ok) {
            noteAnswer(outcome);
            session.complete(batch, outcome.suggestions, undefined, outcome.unknown ?? []);
            for (const { before, after, edits } of written) session.derive(before, after, edits);
            opts.onChecksLeft?.(outcome.checksLeft);
            const latestText = opts.getText();
            const results = session.results(latestText);
            opts.onSuggestions(latestText, results.map((r) => r.suggestion), new Map(results.map((r) => [r.suggestion.id, r.remoteId])));
            updatePolling();
          } else {
            session.fail(batch);
            opts.onFailure?.(outcome.reason);
            break;
          }
          if (epochRef.current !== epoch) { batch = null; break; }
          const afterText = opts.getText();
          if (afterText !== nowText || pendingRef.current) { batch = null; break; }
          batch = session.take(afterText, predicate);
        }
        if (epochRef.current !== epoch) break;
        if (pendingRef.current) {
          const pending = pendingRef.current;
          pendingRef.current = null;
          nextIdleMs = pending.idleMs;
          nextForce = pending.force;
          rangeRef.current = pending.range;
          continue;
        }
        break;
      }
    } finally {
      runningRef.current = false;
      setChecking(false);
      if (pendingRef.current) {
        const pending = pendingRef.current;
        pendingRef.current = null;
        rangeRef.current = pending.range;
        void dispatchRef.current(pending.idleMs, pending.force);
      }
    }
    return anySent;
  };
  useEffect(() => { dispatchRef.current = dispatch; });

  const observe = useCallback((text: string, change?: TextChange) => session.observe(EDITOR_FIELD, text, change), [session]);

  const arm = useCallback(() => {
    lastInputAtRef.current = Date.now();
    clearTimers();
    const opts = optionsRef.current;
    if (!opts.enabled || !opts.getText()) return;
    timersRef.current = [
      setTimeout(() => { void dispatchRef.current(CHECK_PAUSE_MS); }, CHECK_PAUSE_MS),
      setTimeout(() => { void dispatchRef.current(UNFINISHED_PAUSE_MS); }, UNFINISHED_PAUSE_MS),
    ];
  }, [clearTimers]);

  const checkNow = useCallback(async (): Promise<boolean> => {
    clearTimers();
    session.retryFailed(optionsRef.current.getText());
    session.letThrough(optionsRef.current.getText());
    return dispatchRef.current(0, true);
  }, [clearTimers, session]);

  const checkSelection = useCallback(async (start: number, end: number): Promise<boolean> => {
    clearTimers();
    rangeRef.current = { start, end };
    try {
      session.retryFailed(optionsRef.current.getText());
      session.letThrough(optionsRef.current.getText(), (sentence) => sentence.start >= start && sentence.end <= end);
      return await dispatchRef.current(0, true);
    } finally {
      if (!pendingRef.current) rangeRef.current = null;
    }
  }, [clearTimers, session]);

  const disarm = useCallback(() => {
    clearTimers();
    epochRef.current += 1;
    pendingRef.current = null;
    rangeRef.current = null;
  }, [clearTimers]);

  // Stores an empty answer for sentences produced by an accepted fix, so a
  // later typing pause never sends the corrected sentence again. The batch is
  // seeded only for the named sentences of the post-fix text.
  const recordChecked = useCallback((text: string, sentences: string[]) => {
    if (!text || sentences.length === 0) return;
    const wanted = new Set(sentences);
    // One request batch holds at most CHECK_BATCH_MAX_SENTENCES sentences,
    // so seeding loops until every named sentence has an answer stored.
    for (;;) {
      const batch = session.take(text, (sentence) => wanted.has(sentence));
      if (!batch || !session.complete(batch, [])) break;
    }
  }, [session]);

  // Applies the shared derive for a verified write-back (accept, fix all,
  // undo): sentences already known stay known, the rest are rebased. Only
  // source sentences that were previously checked are reported to the
  // server, one applied post per touched checked sentence.
  const recordApplied = useCallback((
    before: string,
    after: string,
    edits: Array<{ start: number; end: number; replacement: string }>,
  ): boolean => {
    if (!before || !after || edits.length === 0) return false;
    if (runningRef.current) writtenRef.current.push({ before, after, edits });
    session.observe(EDITOR_FIELD, after, "fix");
    const hooks = optionsRef.current.checkMemory;
    const checkedBefore = new Map<string, string>();
    if (hooks) {
      for (const sentence of splitSentences(before)) {
        if (session.cacheSummary(sentence.text).hits > 0) checkedBefore.set(sentence.text, sentence.text);
      }
    }
    const derived = session.derive(before, after, edits);
    if (!derived) return false;
    if (hooks && checkedBefore.size > 0) {
      const sorted = [...edits].sort((a, b) => a.start - b.start);
      for (const sentence of splitSentences(before)) {
        if (!checkedBefore.has(sentence.text)) continue;
        const own = sorted
          .filter((edit) => edit.start >= sentence.start && edit.end <= sentence.end)
          .map((edit) => ({ start: edit.start - sentence.start, end: edit.end - sentence.start, replacement: edit.replacement }));
        if (own.length > 0) {
          void Promise.resolve(
            hooks.postApplied(sentence.text, own, settingsRevisionRef.current ?? undefined),
          ).catch(() => undefined);
        }
      }
    }
    emitResults(after);
    updatePolling();
    return true;
  }, [emitResults, session, updatePolling]);

  const dismiss = useCallback((decisionKey: string) => {
    if (!decisionKey) return;
    session.dismiss(decisionKey);
    emitResults();
    updatePolling();
    const hooks = optionsRef.current.checkMemory;
    if (hooks) void Promise.resolve(hooks.postDismissed(decisionKey)).catch(() => undefined);
  }, [emitResults, session, updatePolling]);

  const reset = useCallback(() => {
    clearTimers();
    stopPolling();
    session.reset();
    decisionsRevisionRef.current = null;
    seenDecisionsRevisionRef.current = null;
    settingsRevisionRef.current = null;
    lastStateReadAtRef.current = null;
    pendingRef.current = null;
    setChecking(false);
  }, [clearTimers, session, stopPolling]);

  useEffect(() => () => {
    clearTimers();
    stopPolling();
  }, [clearTimers, stopPolling]);

  // A focus (or return to visibility) reads the state now, so a dismissal
  // made elsewhere lands without waiting for the next interval.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => { void pollState(true).finally(updatePolling); };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
      else stopPolling();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pollState, stopPolling, updatePolling]);

  return { observe, arm, checkNow, checkSelection, disarm, recordChecked, recordApplied, dismiss, checking, settingsRevision: noted && noted.since === sessionRevision ? noted.revision : sessionRevision, reset };
}
