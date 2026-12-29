"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DemoSpentNotice } from "@/components/workspace-access";
import {
  changeDictionary,
  createExpression,
  detectGated,
  dictate,
  getMe,
  isAiOff,
  isQuota,
  isTextsForgotten,
  isUnauthorized,
  learnExpressionsGated,
  proofreadGated,
  checkMemoryDismissedGated,
  checkMemoryStateGated,
  postCheckMemoryAppliedGated,
  postCheckMemoryDismissedGated,
  recordDecision,
  recordMistake,
  forgetMistake,
  registerForgetScope,
  getDictionary,
  getEdgeWords,
  hideGrammarPoint,
  listExpressions,
  recordWritingEvidence,
  newRequestId,
} from "@/features/api/client";
import { checksRemaining } from "@/features/api/quota";
import { publishTextPrivacy, rememberTextEpoch, subscribeTextPrivacy } from "@/features/api/text-privacy-events";
import { getAccessSnapshot } from "@/features/api/access-store";
import { useLoad } from "@/features/api/use-load";
import { useAccess } from "@/features/api/use-access";
import { SELECTION_NOTICE } from "@/features/capture/selection";
import { getSelectionSnapshot, getServerSelectionSnapshot, subscribeSelection } from "@/features/capture/selection-store";
import type { Familiarity, PracticeOffer } from "./practice-offer";
import { hashText } from "@/lib/text";
import type { GrammarNotice, Suggestion } from "@/shared/contracts";
import { connectPersonalDictionary } from "@/shared/writing/personal-dictionary";
import { hasSecret, keepsSecretsFromRevision, withoutSecrets } from "@/shared/writing/secrets";
import type { WritingRange } from "@/lib/expression-matches";
import { cloudAiAvailable, keyProblem, serverHasNoKey } from "./cloud-access";
import { EditorScreen } from "./editor-screen";
import type { AutoCheckSender, CheckMemoryHooks } from "./use-auto-check";
import { mistakeContext } from "./mistake-context";
import { checkLocal, getLocalCheckerStatus, getServerLocalCheckerStatus, subscribeLocalChecker } from "./local-checker";
import { bindToLearner, type DetectOutcome, type DetectSentences } from "./sentence-detect";
import { TextIntentGate } from "@/shared/writing/text-intent";
import { NO_RECHECK, type CheckWithAi, type Dictate, type DictationOutcome, type ProofreadOutcome, type ProviderPause, type RecheckSentences } from "./types";

// A decision is a courtesy to the server's records; failing to send it must never disturb writing.
async function safeHash(text: string): Promise<string> {
  try {
    return await hashText(text);
  } catch {
    // crypto.subtle only exists on secure origins; the server does not check this value.
    return "";
  }
}

// Connects the editor to the account: quota, cloud checks, decisions and practice.
// `recheckSentences` receives the sentences an applied cloud suggestion changed;
// it does nothing until a sentence-level check is plugged in.
export function EditorSession({ recheckSentences = NO_RECHECK }: { recheckSentences?: RecheckSentences } = {}) {
  const access = useAccess();
  const [providerPause, setProviderPause] = useState<ProviderPause | null>(null);
  // What the model on the person's own computer needs, until a check succeeds.
  const [localModelNote, setLocalModelNote] = useState<string | null>(null);
  const capture = useSyncExternalStore(subscribeSelection, getSelectionSnapshot, getServerSelectionSnapshot);
  const localCheckStatus = useSyncExternalStore(subscribeLocalChecker, getLocalCheckerStatus, getServerLocalCheckerStatus);
  const { result: me } = useLoad(getMe);
  const { result: savedExpressions, reload: reloadExpressions } = useLoad(listExpressions);
  const { result: edge } = useLoad(getEdgeWords);
  const intentGate = useMemo(() => new TextIntentGate(), []);
  const learnerId = access.session?.learner.id ?? null;
  const authenticatedEpoch = access.session?.textEpoch;
  const learnerRevision = access.sessionRevision;
  useEffect(() => {
    if (!learnerId || authenticatedEpoch === undefined) {
      intentGate.localForget();
      return;
    }
    const scope = `${window.location.origin}:${learnerId}`;
    intentGate.setScope(scope, rememberTextEpoch(learnerId, authenticatedEpoch));
    return subscribeTextPrivacy((update) => {
      if (update.learnerId !== learnerId || getAccessSnapshot().sessionRevision !== learnerRevision) return;
      if (update.epoch === null) intentGate.localForget();
      else intentGate.setScope(scope, rememberTextEpoch(learnerId, update.epoch));
    });
  }, [intentGate, learnerId, authenticatedEpoch, learnerRevision]);

  // Only gloss on this Mac keeps the shared dictionary. On the website the
  // words stay in this browser.
  const onThisMac = access.session?.localDesktop === true;
  useEffect(() => {
    if (!onThisMac || !learnerId) return;
    return connectPersonalDictionary({ read: getDictionary, change: changeDictionary });
  }, [onThisMac, learnerId]);

  // "Forget my texts" from the Settings UI takes no arguments: the scope it
  // needs is registered here. Hold drops grants and L1 synchronously before
  // the POST; adopt re-arms from the returned epoch; reconcile re-reads the
  // identity when the network outcome is unknown. Cross-tab propagation
  // arrives through the shared text-privacy subscription above.
  useEffect(() => {
    if (!learnerId) {
      registerForgetScope(null);
      return;
    }
    const scope = `${window.location.origin}:${learnerId}`;
    registerForgetScope({
      learnerId,
      // Hold: drop every grant and L1 answer synchronously, before the POST.
      hold: () => intentGate.observeConflict(undefined),
      // Adopt the returned epoch (drops again, re-arms from fresh edits).
      adopt: (epoch) => intentGate.observeConflict(epoch),
      reconcile: async () => {
        const fresh = await getMe();
        if (fresh.ok && getAccessSnapshot().session?.learner.id === learnerId) {
          intentGate.setScope(scope, rememberTextEpoch(learnerId, fresh.data.textEpoch ?? 0));
        }
      },
    });
    return () => registerForgetScope(null);
  }, [intentGate, learnerId]);

  const writingRequest = useCallback(() => {
    const current = getAccessSnapshot();
    const id = current.session?.learner.id;
    if (!id || id !== learnerId || current.sessionRevision !== learnerRevision ||
      intentGate.scopeIdentity() !== `${window.location.origin}:${id}`) return null;
    const version = intentGate.getDropVersion();
    return {
      learnerId: id, knownEpoch: intentGate.scopeEpoch(),
      current: () => getAccessSnapshot().sessionRevision === learnerRevision && intentGate.getDropVersion() === version,
    };
  }, [intentGate, learnerId, learnerRevision]);
  const documentIds = useRef(new Map<string, string>());
  // Decisions are fire-and-forget, but "start practice" must wait for the matching "accepted".
  const decisions = useRef(new Map<string, Promise<unknown>>());

  const checkWithAi: CheckWithAi = useCallback(async (text, fresh): Promise<ProofreadOutcome> => {
    // The explicit button carries the visible scope's epoch, and goes out
    // fresh once after a forget (bypassing the server read cache).
    const request = writingRequest();
    if (!request) return { ok: false, reason: "unavailable" };
    const result = await proofreadGated(text, { ...request, fresh });
    if (!request.current()) return { ok: false, reason: "unavailable" };
    if (result.ok) {
      setProviderPause(null);
      setLocalModelNote(null);
      const { quota, suggestions } = result.data;
      return { ok: true, suggestions, checksLeft: checksRemaining(quota) ?? undefined };
    }
    if (result.code === "rate_limited" && result.retryAt !== undefined
      && result.task !== undefined && result.fallbackConfigured !== undefined) {
      setProviderPause({ retryAt: result.retryAt, task: result.task, fallbackConfigured: result.fallbackConfigured });
    }
    setLocalModelNote(result.localProblem ? result.message : null);
    if (isUnauthorized(result)) void getMe();
    if (isTextsForgotten(result)) {
      intentGate.observeConflict(result.textEpoch);
      if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
      return { ok: false, reason: "unavailable" };
    }
    if (isQuota(result)) return { ok: false, reason: "quota" };
    // Not-ready (e.g. synced key unsuitable) must surface as the Settings/
    // Mac→Providers unavailable state, never a bare failure; refresh /me so
    // readiness (and the check-bar path) reflects the server truth.
    if (result.code === "provider_key_missing" || result.code === "model_not_selected") {
      void getMe();
      return { ok: false, reason: "unavailable" };
    }
    if (isAiOff(result)) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "failed" };
  }, [intentGate, writingRequest]);

  // Sentence-batch auto-check: the same gated proofread, one batch of sentences.
  const checkSentences: AutoCheckSender = useCallback(async (batch) => {
    const request = writingRequest();
    if (!request) return { ok: false, reason: "unavailable" };
    const result = await proofreadGated(batch.text, { ...request, sentences: batch.sentences });
    if (!request.current()) return { ok: false, reason: "unavailable" };
    if (result.ok) {
      setProviderPause(null);
      setLocalModelNote(null);
      return {
        ok: true,
        suggestions: result.data.suggestions,
        checksLeft: checksRemaining(result.data.quota) ?? undefined,
        ...(result.data.unknown ? { unknown: result.data.unknown } : {}),
      };
    }
    if (result.code === "rate_limited" && result.retryAt !== undefined
      && result.task !== undefined && result.fallbackConfigured !== undefined) {
      setProviderPause({ retryAt: result.retryAt, task: result.task, fallbackConfigured: result.fallbackConfigured });
    }
    setLocalModelNote(result.localProblem ? result.message : null);
    if (isUnauthorized(result)) void getMe();
    if (isTextsForgotten(result)) {
      intentGate.observeConflict(result.textEpoch);
      if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
      return { ok: false, reason: "unavailable" };
    }
    if (isQuota(result)) return { ok: false, reason: "quota" };
    if (isAiOff(result)) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "failed" };
  }, [intentGate, writingRequest]);

  // Cache-only twin of the batch sender: the same gated proofread with
  // memoryOnly, used after a settings change so known sentences come back
  // from engine memory and unknown ones stay unsent (never the provider).
  const checkSentencesMemory: AutoCheckSender = useCallback(async (batch) => {
    const request = writingRequest();
    if (!request) return { ok: false, reason: "unavailable" };
    const result = await proofreadGated(batch.text, { ...request, sentences: batch.sentences, memoryOnly: true });
    if (!request.current()) return { ok: false, reason: "unavailable" };
    if (result.ok) {
      setProviderPause(null);
      return {
        ok: true,
        suggestions: result.data.suggestions,
        checksLeft: checksRemaining(result.data.quota) ?? undefined,
        ...(result.data.unknown ? { unknown: result.data.unknown } : {}),
      };
    }
    if (isUnauthorized(result)) void getMe();
    if (isTextsForgotten(result)) {
      intentGate.observeConflict(result.textEpoch);
      if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
      return { ok: false, reason: "unavailable" };
    }
    if (isQuota(result)) return { ok: false, reason: "quota" };
    if (isAiOff(result)) return { ok: false, reason: "unavailable" };
    return { ok: false, reason: "failed" };
  }, [intentGate, writingRequest]);

  // Check-memory hooks: every call re-reads the writing scope (authentic
  // learner + epoch fence) and re-checks currency after the await, exactly
  // like the proofread senders above.
  const checkMemory = useCallback((): CheckMemoryHooks | undefined => {
    if (!learnerId) return undefined;
    return {
      knownEpoch: () => intentGate.scopeEpoch(),
      getState: async () => {
        const request = writingRequest();
        if (!request) return null;
        const result = await checkMemoryStateGated(request);
        if (!request.current()) return null;
        if (result.ok) return result.data;
        if (isUnauthorized(result)) void getMe();
        if (isTextsForgotten(result)) {
          intentGate.observeConflict(result.textEpoch);
          if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
        }
        return null;
      },
      getDismissed: async (since) => {
        const request = writingRequest();
        if (!request) return null;
        const result = await checkMemoryDismissedGated(since, request);
        if (!request.current()) return null;
        if (result.ok) return result.data;
        if (isUnauthorized(result)) void getMe();
        if (isTextsForgotten(result)) {
          intentGate.observeConflict(result.textEpoch);
          if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
        }
        return null;
      },
      postDismissed: async (decisionKey) => {
        const request = writingRequest();
        if (!request) return null;
        const result = await postCheckMemoryDismissedGated(decisionKey, request);
        return request.current() && result.ok ? result.data : null;
      },
      postApplied: async (before, edits, settingsRevision) => {
        const request = writingRequest();
        if (!request) return null;
        const result = await postCheckMemoryAppliedGated(before, edits, {
          ...request,
          ...(settingsRevision === undefined ? {} : { settingsRevision }),
        });
        return request.current() && result.ok ? result.data : null;
      },
      onEpochConflict: (epoch) => {
        intentGate.observeConflict(epoch);
        publishTextPrivacy(learnerId, epoch);
      },
    };
  }, [intentGate, learnerId, writingRequest])();

  const dictateSpeech: Dictate = useCallback(async (audio, signal): Promise<DictationOutcome> => {
    const result = await dictate(audio, signal);
    if (result.ok) {
      setProviderPause(null);
      return { ok: true, text: result.data.text };
    }
    if (result.code === "rate_limited" && result.retryAt !== undefined
      && result.task !== undefined && result.fallbackConfigured !== undefined) {
      setProviderPause({ retryAt: result.retryAt, task: result.task, fallbackConfigured: result.fallbackConfigured });
    }
    if (isUnauthorized(result)) void getMe();
    if (isQuota(result)) return { ok: false, reason: "quota" };
    if (isAiOff(result)) return { ok: false, reason: "unavailable" };
    if (result.code === "provider_key_rejected") return { ok: false, reason: "key_rejected" };
    return { ok: false, reason: "failed" };
  }, []);

  // Stage 1. Failures are quiet: the learner never asked for this call, so only
  // "quota" and "unavailable" change what the editor says.
  const sendSentences: DetectSentences = useCallback(async (sentences): Promise<DetectOutcome> => {
    const request = writingRequest();
    if (!request) return { ok: false, reason: "cancelled" };
    // A sentence with a key or a card number stays here and has nothing to flag.
    const keep = keepsSecretsFromRevision(getAccessSnapshot().session?.settingsRevision);
    const held = sentences.filter((sentence) => keep && hasSecret(sentence.text));
    const open = sentences.filter((sentence) => !held.includes(sentence));
    const quiet = held.map(({ hash }) => ({ hash, scores: { correction: 0, clarity: 0, word_choice: 0 } }));
    if (!open.length) return { ok: true, results: quiet };
    const result = await detectGated(open, request);
    if (!request.current()) return { ok: false, reason: "cancelled" };
    if (result.ok) {
      setProviderPause(null);
      const { sentences: answers, quota } = result.data;
      return {
        ok: true,
        results: [...quiet, ...answers.map((answer) => ({
          hash: answer.hash,
          scores: {
            correction: answer.needs_correction,
            clarity: answer.needs_clarity,
            word_choice: answer.needs_word_choice,
          },
        }))],
        checksLeft: checksRemaining(quota) ?? undefined,
      };
    }
    if (isUnauthorized(result)) void getMe();
    if (isTextsForgotten(result)) {
      intentGate.observeConflict(result.textEpoch);
      if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
      return { ok: false, reason: "unavailable" };
    }
    if (isQuota(result)) return { ok: false, reason: "quota" };
    if (isAiOff(result)) return { ok: false, reason: "unavailable" };
    if (result.code === "rate_limited") {
      if (result.retryAt !== undefined && result.task !== undefined && result.fallbackConfigured !== undefined) {
        setProviderPause({ retryAt: result.retryAt, task: result.task, fallbackConfigured: result.fallbackConfigured });
      }
      return { ok: false, reason: "busy" };
    }
    return { ok: false, reason: "failed" };
  }, [intentGate, writingRequest]);
  // The text belongs to the learner who is signed in now. Every request re-checks
  // that, so a queue that outlives a sign-out or an account switch sends nothing.
  const learnWithAi = useCallback(async (text: string) => {
    const request = writingRequest();
    if (!request) return { ok: false as const, reason: "unavailable" as const };
    // Spaces keep every offset, so the answer still fits the full text.
    const result = await learnExpressionsGated(
      keepsSecretsFromRevision(getAccessSnapshot().session?.settingsRevision) ? withoutSecrets(text) : text, request,
    );
    if (!request.current()) return { ok: false as const, reason: "unavailable" as const };
    if (result.ok) return { ok: true as const, suggestions: result.data.suggestions };
    if (isUnauthorized(result)) void getMe();
    if (isTextsForgotten(result)) {
      intentGate.observeConflict(result.textEpoch);
      if (result.textEpoch !== undefined) publishTextPrivacy(request.learnerId, result.textEpoch);
    }
    return { ok: false as const, reason: isQuota(result) ? "quota" as const : isAiOff(result) ? "unavailable" as const : "failed" as const };
  }, [intentGate, writingRequest]);
  const onIndependentWriting = useCallback(async (text: string, assistedRanges: WritingRange[]) => {
    if (!learnerId || getAccessSnapshot().session?.learner.id !== learnerId) return false;
    const key = `${learnerId}:${capture.revision}`;
    let documentId = documentIds.current.get(key);
    if (!documentId) {
      documentId = newRequestId();
      documentIds.current.set(key, documentId);
    }
    const result = await recordWritingEvidence({ documentId, text, assistedRanges });
    if (!result.ok && isUnauthorized(result)) void getMe();
    return result.ok;
  }, [learnerId, capture.revision]);
  const detectSentences = useMemo(
    () => bindToLearner(sendSentences, learnerId, () => getAccessSnapshot().session?.learner.id ?? null),
    [sendSentences, learnerId],
  );

  const onDecision = useCallback((suggestion: Suggestion, decision: "accepted" | "rejected" | "stale", text: string) => {
    // Only cloud suggestions exist on the server.
    if (suggestion.source !== "ai") return;
    const sent = safeHash(text)
      .then((hash) => recordDecision(suggestion.id, decision, hash))
      .catch(() => undefined);
    decisions.current.set(suggestion.id, sent);
  }, []);

  // The third accepted fix of the same mistake in 14 days adds a grammar
  // point; the answer says so once, and the quiet line stays a few seconds.
  const [noteState, setNoteState] = useState<{ note: GrammarNotice; learnerId: string | null } | null>(null);
  const grammarTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A note belongs to the learner who earned it; another learner never sees it.
  const grammarNote = noteState && noteState.learnerId === learnerId ? noteState.note : null;
  const onMistake = useCallback((suggestion: Suggestion, text: string, eventId: string) => {
    const around = mistakeContext(text, suggestion.start, suggestion.end);
    if (!around || !getAccessSnapshot().session) return;
    void recordMistake({
      suggestionId: eventId,
      original: suggestion.original,
      replacement: suggestion.replacement,
      context: around.context,
      spanStart: around.spanStart,
      reason: suggestion.reason.slice(0, 400),
    }).then((result) => {
      if (!result.ok || !result.data.repeated) return;
      setNoteState({ note: result.data.repeated, learnerId: getAccessSnapshot().session?.learner.id ?? null });
      if (grammarTimer.current) clearTimeout(grammarTimer.current);
      grammarTimer.current = setTimeout(() => setNoteState(null), 20_000);
    }).catch(() => undefined);
  }, []);
  const onMistakesUndone = useCallback((eventIds: string[]) => {
    for (const eventId of eventIds) void forgetMistake(eventId).catch(() => undefined);
  }, []);
  const onGrammarNotForMe = useCallback(() => {
    const note = grammarNote;
    setNoteState(null);
    if (note) void hideGrammarPoint(note.pointId).catch(() => undefined);
  }, [grammarNote]);

  const onStartPractice = useCallback(
    async (offer: PracticeOffer, familiarity: Familiarity): Promise<boolean> => {
      await decisions.current.get(offer.suggestionId);
      const result = await createExpression({ suggestionId: offer.suggestionId, familiarity });
      if (result.ok) {
        reloadExpressions();
        return true;
      }
      if (isUnauthorized(result)) void getMe();
      return false;
    },
    [reloadExpressions],
  );

  const quota = me?.ok ? me.data.quotas.proofread : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {capture.result ? (
        <p role="status" className="mx-auto w-full max-w-6xl shrink-0 px-4 pt-2 text-sm text-ink-muted">
          {SELECTION_NOTICE[capture.result.status]}
        </p>
      ) : null}
      {me?.ok && !me.data.aiEnabled && me.data.accessMode === "hosted" && !serverHasNoKey(me.data) ? (
        <div className="mx-auto w-full max-w-6xl shrink-0 px-4 pt-2"><DemoSpentNotice /></div>
      ) : null}
      <div className="min-h-0 flex-1">
        <EditorScreen
          key={`${access.learnerRevision}:${capture.revision}`}
          draftOwner={learnerId}
          initialText={capture.result?.status === "accepted" ? capture.result.text : ""}
          expressions={savedExpressions?.ok ? savedExpressions.data.expressions.map((item) => item.expression) : []}
          learningListFailed={savedExpressions?.ok === false}
          learnWithAi={learnWithAi}
          onIndependentWriting={onIndependentWriting}
          checksLeft={me?.ok && serverHasNoKey(me.data) ? null : checksRemaining(quota)}
          unlimitedChecks={quota?.unlimited}
          providerPause={providerPause}
          localModelNote={localModelNote}
          aiAvailable={me?.ok ? cloudAiAvailable(me.data, access.hasKey, "writing") : false}
          keyProblem={me?.ok ? keyProblem(me.data, access) : null}
          keysOnServer={me?.ok ? me.data.keySource === "server" : false}
          checkWithAi={checkWithAi}
          checkSentences={checkSentences}
          sendMemory={checkSentencesMemory}
          checkMemory={checkMemory}
          settingsRevision={me?.ok ? me.data.settingsRevision : undefined}
          dictate={dictateSpeech}
          detectSentences={detectSentences}
          textIntent={intentGate}
          checkLocal={checkLocal}
          localCheckStatus={localCheckStatus}
          onDecision={onDecision}
          edgeWords={edge?.ok ? edge.data.words : undefined}
          onMistake={onMistake}
          onMistakesUndone={onMistakesUndone}
          grammarNote={grammarNote}
          onGrammarNotForMe={onGrammarNotForMe}
          onStartPractice={onStartPractice}
          recheckSentences={recheckSentences}
        />
      </div>
    </div>
  );
}
