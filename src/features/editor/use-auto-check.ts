"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  SentenceCheckSession,
  CHECK_PAUSE_MS,
  UNFINISHED_PAUSE_MS,
  sentenceReady,
  type CheckBatch,
} from "@/shared/writing/check-pipeline";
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
  | { ok: true; suggestions: Suggestion[]; checksLeft?: number; unknown?: number[] }
  | { ok: false; reason: "quota" | "unavailable" | "failed" };

export type AutoCheckSender = (batch: CheckBatch) => Promise<AutoSendOutcome>;

export type AutoCheckOptions = {
  enabled: boolean;
  getText: () => string;
  getCaret: () => number | null;
  send: AutoCheckSender;
  onSuggestions: (text: string, suggestions: Suggestion[], remoteIds?: Map<string, string>) => void;
  onChecksLeft?: (n: number | undefined) => void;
  onFailure?: (reason: "quota" | "unavailable" | "failed") => void;
  resolveAllowed?: (text: string) => Promise<Set<string>>;
};

export type AutoCheck = {
  arm: () => void;
  checkNow: () => Promise<boolean>;
  checkSelection: (start: number, end: number) => Promise<boolean>;
  disarm: () => void;
  recordChecked: (text: string, sentences: string[]) => void;
  checking: boolean;
  reset: () => void;
};

type Dispatch = (idleMs: number, force?: boolean) => Promise<boolean>;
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
  const lastInputAtRef = useRef(0);
  const rangeRef = useRef<{ start: number; end: number } | null>(null);
  const epochRef = useRef(0);
  const [checking, setChecking] = useState(false);
  const dispatchRef = useRef<Dispatch>(async () => false);

  useEffect(() => {
    optionsRef.current = options;
  });

  const clearTimers = useCallback(() => {
    for (const timer of timersRef.current) clearTimeout(timer);
    timersRef.current = [];
  }, []);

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
          return sentenceReady(position, opts.getCaret(), nextIdleMs);
        };
        let batch = session.take(nowText, predicate);
        while (batch) {
          anySent = true;
          let outcome: AutoSendOutcome;
          try {
            outcome = await opts.send(batch);
          } catch {
            outcome = { ok: false, reason: "failed" };
          }
          if (outcome.ok) {
            session.complete(batch, outcome.suggestions, undefined, outcome.unknown ?? []);
            opts.onChecksLeft?.(outcome.checksLeft);
            const latestText = opts.getText();
            const results = session.results(latestText);
            opts.onSuggestions(latestText, results.map((r) => r.suggestion), new Map(results.map((r) => [r.suggestion.id, r.remoteId])));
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
    return dispatchRef.current(0, true);
  }, [clearTimers, session]);

  const checkSelection = useCallback(async (start: number, end: number): Promise<boolean> => {
    clearTimers();
    rangeRef.current = { start, end };
    try {
      session.retryFailed(optionsRef.current.getText());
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

  const reset = useCallback(() => {
    clearTimers();
    session.reset();
    pendingRef.current = null;
    setChecking(false);
  }, [clearTimers, session]);

  useEffect(() => () => {
    clearTimers();
  }, [clearTimers]);

  return { arm, checkNow, checkSelection, disarm, recordChecked, checking, reset };
}
