"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { canApply, hashText, normalizeText, splitSentences } from "@/lib/text";
import { MAX_TEXT_LENGTH, type EdgeWord, type Expression, type GrammarNotice as GrammarNoticeState, type Suggestion } from "@/shared/contracts";
import { GrammarNote } from "./grammar-note";
import { EdgeWordsLine } from "./edge-words-line";
import { unassistedMatches, type WritingRange } from "@/lib/expression-matches";
import { TryYourselfCard } from "./try-yourself-card";
import { offerFromSuggestion, type Familiarity, type PracticeOffer } from "./practice-offer";
import { CheckBar } from "./check-bar";
import type { KeyProblem } from "@/shared/provider-key-copy";
import { readDraft, saveDraft } from "./draft";
import { HeldBackNote, LanguageNote } from "./language-note";
import { DictateButton } from "./dictate-button";
import { AdviceCheck } from "@/shared/writing/advice-check";
import { mergeCheckSuggestions } from "@/shared/writing/check-pipeline";
import { respectDictionary } from "@/shared/writing/dictionary";
import { canUndo, createDoc, editorReducer, planSafeFixes, reportApplied } from "./editor-reducer";
import { InlinePopover } from "./inline-popover";
import { pickSuggestion, popoverReducer, sortedIndex, suggestionForCaret, type PopoverState } from "./popover-state";
import {
  SentenceDetector,
  locateSentence,
  offsetSuggestions,
  sentenceTextsIn,
  type DetectInput,
  type DetectSentences,
  type SentenceFlag,
} from "./sentence-detect";
import type { SentenceJobState } from "./sentence-flag-card";
import { SuggestionRail, type LearningStatus, type RailNotice } from "./suggestion-rail";
import { tabForSuggestion, type RailTab } from "./rail-state";
import {
  addPersonalDictionaryWord,
  getEmptyPersonalDictionarySnapshot,
  getPersonalDictionarySnapshot,
  subscribePersonalDictionary,
} from "@/shared/writing/personal-dictionary";
import { checkLanguagesFromRevision } from "@/shared/writing/check-languages";
import { leftOutLanguages, forOwnUse } from "@/shared/writing/checked-text";
import { hasSecret, keepsSecretsFromRevision } from "@/shared/writing/secrets";
import { SamplePicker } from "./sample-picker";
import type { CheckLocal, CheckStatus, CheckWithAi, Dictate, ProofreadOutcome, ProviderPause, RecheckSentences } from "./types";
import { changeFromInput, type TextChange } from "@/shared/writing/large-text";
import { sentencesTouchedBy, useAutoCheck, type AutoCheck, type AutoCheckSender, type CheckMemoryHooks } from "./use-auto-check";
import { WritingSurface, type WritingSurfaceHandle } from "./writing-surface";
import type { LocalCheckStatus } from "./local-checker";
import {
  attributedTextChange,
  changedOccurrenceKeys,
  intentOccurrenceKey,
  explicitOccurrenceKeys,
  intentSentences,
  isTrustedInputType,
  type TextIntentGate,
} from "@/shared/writing/text-intent";

function subscribeToViewportChange(onStoreChange: () => void): () => void {
  window.addEventListener("resize", onStoreChange);
  return () => window.removeEventListener("resize", onStoreChange);
}

type OfferState = { phase: "ask" | "saving" | "error" | "started"; offer: PracticeOffer };

export type EditorScreenProps = {
  expressions?: Expression[];
  learningListFailed?: boolean;
  learnWithAi?: (text: string) => Promise<{ ok: true; suggestions: Suggestion[] } | { ok: false; reason: "failed" | "quota" | "unavailable" }>;
  onIndependentWriting?: (text: string, assistedRanges: WritingRange[]) => Promise<boolean>;
  practiceHref?: string;
  initialText?: string;
  // The signed-in learner whose draft this tab keeps. Missing (gallery): nothing is kept.
  draftOwner?: string | null;
  // Must be ranges into initialText; anything that does not fit is dropped.
  initialSuggestions?: Suggestion[];
  // Checks left today; null when unknown. A number reported by a check wins over this.
  checksLeft?: number | null;
  unlimitedChecks?: boolean;
  providerPause?: ProviderPause | null;
  localModelNote?: string | null;
  // False when the server says cloud checking is off today. Local checks still work.
  aiAvailable?: boolean;
  // Keys are managed in the Mac app: the unavailable message points to Settings.
  keysOnServer?: boolean;
  // The learner's own key is missing or was refused by the provider.
  keyProblem?: KeyProblem | null;
  initialCheckStatus?: CheckStatus;
  // Cloud check. When missing, the check button reports that AI checking is unavailable.
  checkWithAi?: CheckWithAi;
  // Sentence-batch auto-check. When given (and AI is available) changed sentences
  // are sent automatically after a typing pause and the detector stays off.
  checkSentences?: AutoCheckSender;
  // Cache-only sender and check-memory hooks, wired by the session owner.
  sendMemory?: AutoCheckSender;
  checkMemory?: CheckMemoryHooks;
  settingsRevision?: string;
  // In-browser rule checker. Runs shortly after the learner stops typing.
  checkLocal?: CheckLocal;
  localCheckStatus?: LocalCheckStatus;
  // Adds the expression to the learner's practice list. Resolves true when it was saved.
  // Without it the card simply confirms (used by the gallery).
  onStartPractice?: (offer: PracticeOffer, familiarity: Familiarity) => Promise<boolean>;
  // Called for every decision on a suggestion, with the text the learner was looking at.
  // "stale" means a cloud suggestion disappeared without the learner deciding.
  onDecision?: (suggestion: Suggestion, decision: "accepted" | "rejected" | "stale", text: string) => void;
  // Called for each correction of a mistake the learner applies, with a fresh
  // event id; Undo reports the ids it takes back. Both are optional.
  onMistake?: (suggestion: Suggestion, text: string, eventId: string) => void;
  onMistakesUndone?: (eventIds: string[]) => void;
  // The quiet "added to practice" line, and what "Not for me" does.
  grammarNote?: GrammarNoticeState | null;
  onGrammarNotForMe?: () => void;
  // Words to try today, shown as one quiet line under the writing field.
  edgeWords?: EdgeWord[];
  // Called once after the learner applies a cloud suggestion, with the sentences
  // of the new text that changed (ranges into that text) and the text itself.
  recheckSentences?: RecheckSentences;
  // Stage 1. When given, sentences that changed are sent here after a typing
  // pause; the answers become badges. Without it the editor only has the button.
  detectSentences?: DetectSentences;
  // Privacy gate for cloud checks. The detector only sends occurrence keys it
  // allows; a forget or a 409 clears answers and cloud suggestions at once.
  // Missing (gallery, previews): the detector sends nothing.
  textIntent?: TextIntentGate;
  // Overrides the typing pause (milliseconds); the default is for real use.
  detectPauseMs?: number;
  // Voice input: turns speech into text inserted at the caret. No button without it.
  dictate?: Dictate;
};

// AI answers do not know the learner's dictionary, so its words come out here.
function withoutOwnWords(suggestions: Suggestion[]): Suggestion[] {
  return respectDictionary(suggestions, getPersonalDictionarySnapshot());
}

export function EditorScreen({
  initialText = "",
  draftOwner = null,
  initialSuggestions = [],
  checksLeft: checksLeftProp = null,
  unlimitedChecks = false,
  providerPause = null,
  localModelNote = null,
  aiAvailable = true,
  keysOnServer = false,
  keyProblem = null,
  initialCheckStatus = "idle",
  checkWithAi,
  checkSentences,
  sendMemory,
  checkMemory,
  settingsRevision,
  checkLocal,
  localCheckStatus,
  onStartPractice,
  onDecision,
  onMistake,
  onMistakesUndone,
  grammarNote = null,
  onGrammarNotForMe,
  edgeWords = [],
  recheckSentences,
  detectSentences,
  textIntent,
  detectPauseMs,
  expressions = [],
  learningListFailed = false,
  learnWithAi,
  onIndependentWriting,
  practiceHref = "/practice",
  dictate,
}: EditorScreenProps) {
  const [held, dispatch] = useReducer(editorReducer, undefined, () => createDoc(initialText, initialSuggestions));
  const [activeId, setActiveId] = useState<string | null>(null);
  const [status, setStatus] = useState<CheckStatus>(initialCheckStatus);
  // Set by a finished check; until then the number from the page is used.
  const [reportedChecksLeft, setReportedChecksLeft] = useState<number | null>(null);
  const checksLeft = unlimitedChecks ? null : reportedChecksLeft ?? checksLeftProp;
  const [checkedClean, setCheckedClean] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const railRef = useRef<HTMLElement>(null);
  const scrimRef = useRef<HTMLButtonElement>(null);
  // The sheet covers the text only in a narrow window, where its scrim shows;
  // in a wide one it is a plain column beside the text.
  const sheetModal = useSyncExternalStore(
    subscribeToViewportChange,
    () => {
      if (!sheetOpen) return false;
      return scrimRef.current ? getComputedStyle(scrimRef.current).display !== "none" : false;
    },
    () => false,
  );
  const [notice, setNotice] = useState<RailNotice | null>(null);
  const [sampleNotice, setSampleNotice] = useState("");
  const [offerState, setOfferState] = useState<OfferState | null>(null);
  const [activeFlagId, setActiveFlagId] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Record<string, SentenceJobState>>({});
  const [activeTab, setActiveTab] = useState<RailTab>("checks");
  const dictionaryWords = useSyncExternalStore(
    subscribePersonalDictionary,
    getPersonalDictionarySnapshot,
    getEmptyPersonalDictionarySnapshot,
  );
  // The same rules as in the extension and the Mac app decide what of the
  // findings is shown. Advice whose own text needs a fix is left out here.
  const [adviceSeen, setAdviceSeen] = useState(0);
  const advice = useMemo(() => (checkLocal
    ? new AdviceCheck(async (text) => checkLocal(text, []), () => setAdviceSeen((seen) => seen + 1)) : null), [checkLocal]);
  const doc = useMemo(() => {
    const { text, suggestions } = held;
    const cloud = suggestions.filter((s) => s.source === "ai");
    const ready = advice ? advice.review(text, cloud, dictionaryWords) : cloud;
    return { ...held, suggestions: mergeCheckSuggestions(text, suggestions.filter((s) => s.source === "local"), ready, undefined, dictionaryWords) };
    // adviceSeen changes when the device check of a piece of advice is done.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held, advice, adviceSeen, dictionaryWords]);
  // Words the learner added, here or in another place, are no longer marked.
  useEffect(() => dispatch({ type: "respectDictionary", words: dictionaryWords }), [dictionaryWords]);
  const [learningState, setLearningState] = useState<{ text: string; status: LearningStatus }>({ text: "", status: "idle" });
  const reviewedFlags = useRef(new Set<string>());
  const lastManualCheck = useRef<string | null>(null);
  const learningRequests = useRef(new Map<string, { status: LearningStatus; suggestions?: Suggestion[] }>());
  const independent = useMemo(() => {
    const found = unassistedMatches(forOwnUse(doc.text), expressions, doc.assisted);
    return [...new Map(found.map((match) => [match.expression.id, match.expression])).values()];
  }, [doc.text, expressions, doc.assisted]);
  const recordedWriting = useRef(new Set<string>());
  const composingRef = useRef(false);
  useEffect(() => {
    if (!onIndependentWriting || independent.length === 0) return;
    const text = doc.text;
    const assisted = doc.assisted;
    const timer = setTimeout(() => {
      if (composingRef.current || recordedWriting.current.has(text)) return;
      recordedWriting.current.add(text);
      void onIndependentWriting(text, assisted).then((ok) => {
        if (!ok) recordedWriting.current.delete(text);
      }).catch(() => recordedWriting.current.delete(text));
    }, 800);
    return () => clearTimeout(timer);
  }, [doc.text, doc.assisted, independent, onIndependentWriting]);
  const [popover, setPopover] = useState<PopoverState>(null);
  // Bumped when the text scrolls or resizes, so the popover follows its word.
  const [layoutTick, setLayoutTick] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<WritingSurfaceHandle>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const noticeCounter = useRef(0);

  const showNotice = useCallback((text: string) => {
    noticeCounter.current += 1;
    setNotice({ id: noticeCounter.current, text });
  }, []);

  // Status messages clear themselves.
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  // Latest values for callbacks that outlive a render (timers, finished requests).
  const docRef = useRef(doc);
  const autoCheckRef = useRef<AutoCheck | null>(null);
  const remoteIdsRef = useRef<Map<string, string>>(new Map());
  const withServerId = useCallback((suggestion: Suggestion): Suggestion => {
    const remote = remoteIdsRef.current.get(suggestion.id);
    return remote && remote !== suggestion.id ? { ...suggestion, id: remote } : suggestion;
  }, []);
  // The draft comes back once the learner is known, and only into an empty
  // editor. Cloud checks do not start for it: nobody typed it just now.
  const draftFor = useRef<string | null>(null);
  useEffect(() => {
    if (!draftOwner) return;
    if (draftFor.current !== draftOwner) {
      draftFor.current = draftOwner;
      const draft = doc.text === "" ? readDraft(draftOwner) : null;
      if (draft) {
        dispatch({ type: "replace", text: normalizeText(draft) });
        return;
      }
    }
    saveDraft(draftOwner, doc.text);
  }, [draftOwner, doc.text]);
  const checkWithAiRef = useRef(checkWithAi);
  const jobsRef = useRef(jobs);
  const detectInputRef = useRef<DetectInput>({ text: doc.text, localRanges: [], holdRanges: [] });
  useEffect(() => {
    docRef.current = doc;
    checkWithAiRef.current = checkWithAi;
    jobsRef.current = jobs;
  });

  // Stage 1: the detector looks at changed sentences after a typing pause.
  // Funding changes clear a previous hosted quota stop without discarding the draft.
  // The privacy gate holds every occurrence it has not authorized: without a
  // textIntent (gallery, previews) the detector sends nothing at all.
  const { detector } = useMemo(() => ({
    unlimitedChecks,
    detector: new SentenceDetector({
      pauseMs: detectPauseMs,
      isAllowed: textIntent ? (key, text) => textIntent.isAllowed(key, text) : () => false,
    }),
  }), [detectPauseMs, unlimitedChecks, textIntent]);
  useEffect(() => {
    detector.setDetect(detectSentences);
  }, [detector, detectSentences]);
  // A forget or a 409 drops L1 answers, stale cloud suggestions and queued
  // work synchronously. Draft text and local checks are untouched.
  useEffect(() => {
    if (!textIntent) return;
    return textIntent.subscribeDrops(() => {
      detector.forgetCloudResults();
      autoCheckRef.current?.reset();
      reviewedFlags.current.clear();
      learningRequests.current.clear();
      lastManualCheck.current = null;
      jobsRef.current = {};
      setJobs({});
      setPopover(null);
      setActiveFlagId(null);
      setOfferState(null);
      setCheckedClean(false);
      setStatus("idle");
      const text = docRef.current.text;
      setLearningState({ text, status: "idle" });
      dispatch({ type: "receive", source: "ai", forText: text, suggestions: [] });
      dispatch({ type: "receiveLearning", forText: text, suggestions: [] });
    });
  }, [detector, textIntent]);
  // Leaving the page or switching learner ends the queue: sentences that were
  // not sent yet belong to a text nobody is looking at any more.
  useEffect(() => () => detector.stop(), [detector]);
  const detectVersion = useSyncExternalStore(detector.subscribe, detector.getVersion, detector.getVersion);
  const detectStatus = detector.getStatus();
  const autoCheckEnabled = checkSentences !== undefined && aiAvailable;
  const detectEnabled = detectSentences !== undefined && aiAvailable && !autoCheckEnabled;
  const resolveAllowed = useCallback(async (text: string) => {
    const positions = splitSentences(text);
    if (!textIntent) return new Set(positions.map((pos) => `${pos.start}:${pos.end}`));
    const out = new Set<string>();
    for (const pos of positions) {
      const hash = await hashText(pos.text);
      if (textIntent.isAllowed(intentOccurrenceKey(hash, pos.start, pos.end), text)) out.add(`${pos.start}:${pos.end}`);
    }
    return out;
  }, [textIntent]);

  // Cloud suggestions that are still pending hold their sentence back from the
  // detector: the cards already say what is wrong there.
  const localRanges = useMemo(
    () => doc.suggestions.filter((s) => s.source === "local").map(({ start, end }) => ({ start, end })),
    [doc.suggestions],
  );
  const holdRanges = useMemo(
    () => doc.suggestions.filter((s) => s.source === "ai" && s.origin !== "learning").map(({ start, end }) => ({ start, end })),
    [doc.suggestions],
  );
  useEffect(() => {
    detectInputRef.current = { text: doc.text, localRanges, holdRanges };
  }, [doc.text, localRanges, holdRanges]);

  // Both native events must describe the same exact edit of this textarea.
  const beforeInput = useRef<{ text: string; selection: WritingRange; type: string; drop: number } | null>(null);
  const inputChange = useRef<{ before: string; after: string; range: WritingRange | null; drop: number } | null>(null);
  // How the newest text came about, when that is known.
  const textChange = useRef<TextChange | undefined>(undefined);
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !textIntent) return;
    const before = (rawEvent: Event) => {
      const event = rawEvent as InputEvent;
      const field = event.target;
      if (!(field instanceof HTMLTextAreaElement) || !isTrustedInputType(event.inputType, event.isTrusted)) {
        beforeInput.current = null;
        return;
      }
      const offset = (index: number) => normalizeText(field.value.slice(0, index)).length;
      beforeInput.current = {
        text: normalizeText(field.value),
        selection: { start: offset(field.selectionStart), end: offset(field.selectionEnd) },
        type: event.inputType, drop: textIntent.getDropVersion(),
      };
    };
    const after = (rawEvent: Event) => {
      const event = rawEvent as InputEvent;
      const field = event.target;
      const prior = beforeInput.current;
      beforeInput.current = null;
      inputChange.current = null;
      textChange.current = changeFromInput(event.inputType);
      if (!(field instanceof HTMLTextAreaElement) || !prior || !event.isTrusted || event.inputType !== prior.type) return;
      const text = normalizeText(field.value);
      const caret = normalizeText(field.value.slice(0, field.selectionEnd)).length;
      inputChange.current = {
        before: prior.text,
        after: text,
        range: attributedTextChange(prior.text, text, prior.selection, caret, prior.type),
        drop: prior.drop,
      };
    };
    container.addEventListener("beforeinput", before, true);
    container.addEventListener("input", after, true);
    return () => {
      container.removeEventListener("beforeinput", before, true);
      container.removeEventListener("input", after, true);
    };
  }, [textIntent]);

  useEffect(() => {
    const change = inputChange.current;
    inputChange.current = null;
    if ((!detectEnabled && !autoCheckEnabled) || doc.text === "") return;
    let cancelled = false;
    void (async () => {
      if (textIntent && change?.after === doc.text && change.drop === textIntent.getDropVersion()) {
        const [before, after] = await Promise.all([intentSentences(change.before, hashText), intentSentences(change.after, hashText)]);
        if (!cancelled && change.drop === textIntent.getDropVersion()) {
          textIntent.grant(doc.text, changedOccurrenceKeys(before, after, change.range));
        }
      }
      if (!cancelled) {
        if (autoCheckEnabled) {
          // Programmatic edits (Apply, Fix all, Undo) carry no typing input
          // event, so they never start a new check; only typing arms it.
          if (change && change.after === doc.text) autoCheckRef.current?.arm();
        } else detector.schedule(() => detectInputRef.current);
      }
    })().catch(() => undefined);
    return () => {
      cancelled = true;
      detector.cancel();
    };
  }, [detector, detectEnabled, autoCheckEnabled, doc.text, textIntent]);

  const flags = useMemo(
    () => (detectEnabled ? detector.flagsFor(doc.text, holdRanges, localRanges) : []),
    // detectVersion changes whenever the detector learns something new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [detector, detectEnabled, detectVersion, doc.text, holdRanges, localRanges],
  );

  // Cloud suggestions that vanished without a decision are reported once per batch.
  const onDecisionRef = useRef(onDecision);
  const reportedStale = useRef(doc.stale);
  const recheckRef = useRef(recheckSentences);
  useEffect(() => {
    onDecisionRef.current = onDecision;
    recheckRef.current = (ranges, text) => {
      recheckSentences?.(ranges, text);
      if (!detectEnabled || (textIntent?.scopeEpoch() ?? 0) > 0) return;
      detector.flush(() => detectInputRef.current, sentenceTextsIn(text, ranges));
    };
  });
  useEffect(() => {
    if (reportedStale.current === doc.stale) return;
    reportedStale.current = doc.stale;
    for (const suggestion of doc.stale.items) onDecisionRef.current?.(withServerId(suggestion), "stale", doc.stale.text);
  }, [doc.stale]);

  // A cloud suggestion that was just applied is passed on once, so the sentences
  // it changed can be checked again.
  const reportedApplied = useRef(doc.applied);
  useEffect(() => {
    reportedApplied.current = reportApplied(reportedApplied.current, doc.applied, recheckRef.current);
  }, [doc.applied]);

  // Local checks run shortly after typing stops. They are best effort: a
  // failing local checker must never get in the way of writing.
  useEffect(() => {
    if (!checkLocal || doc.text === "") return;
    const forText = doc.text;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const found = await checkLocal(forText, dictionaryWords);
        if (!cancelled) dispatch({ type: "receive", source: "local", forText, suggestions: found });
      } catch {
        // Intentionally ignored, see above.
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [checkLocal, dictionaryWords, doc.text]);

  // Mistake events of each applied fix, newest last, so Undo can take back
  // exactly what it undoes. Typing after a fix makes Undo impossible, and the
  // list is cleared with it.
  const mistakeBatches = useRef<string[][]>([]);
  // The last verified write-back (apply/Fix all), so Undo can derive back
  // with the inverse edits instead of re-checking the restored sentence.
  const lastAppliedRef = useRef<{
    before: string; after: string;
    edits: Array<{ start: number; end: number; replacement: string }>;
    inverseEdits: Array<{ start: number; end: number; replacement: string }>;
  } | null>(null);
  const reportMistakes = (suggestions: Suggestion[], text: string) => {
    if (!onMistake) return;
    const ids: string[] = [];
    for (const suggestion of suggestions) {
      if (suggestion.category !== "error") continue;
      const eventId = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      ids.push(eventId);
      onMistake(suggestion, text, eventId);
    }
    mistakeBatches.current.push(ids);
  };
  const undo = useCallback(() => {
    autoCheckRef.current?.disarm();
    const stored = lastAppliedRef.current;
    dispatch({ type: "undo" });
    // Deriving back keeps the restored sentence known: its fix shows again
    // with no dispatch for it (T16). Falls back to the reducer's restore.
    if (stored && docRef.current.text === stored.after) {
      autoCheckRef.current?.recordApplied(stored.after, stored.before, stored.inverseEdits);
      lastAppliedRef.current = null;
    }
    setPopover(null);
    showNotice("Undone.");
    const undone = mistakeBatches.current.pop();
    if (undone?.length) onMistakesUndone?.(undone);
  }, [showNotice, onMistakesUndone]);

  // Cmd/Ctrl+Z undoes the last applied suggestion while focus is outside a text field.
  // Inside the textarea the browser's own undo keeps handling typing.
  const undoAvailable = canUndo(doc);
  useEffect(() => {
    if (!undoAvailable) mistakeBatches.current = [];
  }, [undoAvailable]);
  useEffect(() => {
    if (!undoAvailable) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.isContentEditable)) return;
      event.preventDefault();
      undo();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [undoAvailable, undo]);

  // The inline popover shows one suggestion at the underlined word; a popover
  // whose suggestion is gone (edited, replaced, applied elsewhere) is not drawn.
  const popoverSuggestion = popover ? doc.suggestions.find((s) => s.id === popover.id) : undefined;
  const popoverId = popoverSuggestion ? popoverSuggestion.id : null;
  const popoverVia = popover ? popover.via : "pointer";
  const safeCount = useMemo(() => planSafeFixes(doc.text, doc.suggestions).length, [doc.text, doc.suggestions]);

  const getPopoverAnchor = () => {
    const container = containerRef.current;
    return popoverId && container ? (surfaceRef.current?.anchorOf(popoverId, container) ?? null) : null;
  };
  const revealPopoverWord = () => {
    if (popoverId) surfaceRef.current?.reveal(popoverId);
  };
  const bumpLayout = () => setLayoutTick((tick) => tick + 1);
  const lostPopover = () => setPopover(null);

  // A click anywhere else on the page puts the popover away; clicks in the text
  // are handled by the text itself (they may open another underline).
  useEffect(() => {
    if (!popoverId) return;
    const onPointerDown = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest("[data-inline-popover], [data-writing-surface]")) return;
      setPopover(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [popoverId]);

  // After a fix from the popover the caret goes behind the new words, so typing
  // can go on where the learner was.
  const pendingCaret = useRef<{ position: number; source: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    const pending = pendingCaret.current;
    if (!pending) return;
    pendingCaret.current = null;
    if (document.activeElement === pending.source || document.activeElement === document.body) {
      surfaceRef.current?.focus(pending.position);
    }
  }, [doc.text, popoverId]);

  // Move focus into the sheet when it opens.
  useLayoutEffect(() => {
    if (!sheetOpen) return;
    railRef.current?.querySelector<HTMLElement>('button[aria-label="Close suggestions"]')?.focus();
  }, [sheetOpen]);

  const openSheet = () => {
    openerRef.current = document.activeElement as HTMLElement | null;
    setSheetOpen(true);
  };
  const closeSheet = useCallback(() => {
    setSheetOpen(false);
    openerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!sheetModal) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
        if ((event.target as Element | null)?.closest('button[aria-controls$="-word-reason"]')) return;
        event.preventDefault();
        event.stopPropagation();
        closeSheet();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(railRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ) ?? [])].filter((element) => {
        const style = getComputedStyle(element);
        return element.tabIndex >= 0
          && element.getAttribute("aria-hidden") !== "true"
          && !element.closest("[inert]")
          && element.getClientRects().length > 0
          && style.display !== "none"
          && style.visibility !== "hidden";
      });
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!railRef.current?.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [sheetModal, closeSheet]);

  const handleChange = (raw: string, composing: boolean, assisted?: WritingRange) => {
    composingRef.current = composing;
    // Kept before the text is drawn: if drawing it fails, it is not lost.
    if (draftOwner && draftFor.current === draftOwner) saveDraft(draftOwner, raw);
    // Normalizing mid-composition would fight the input method.
    dispatch({ type: "edit", text: composing ? raw : normalizeText(raw), assisted });
    setPopover(null);
    setCheckedClean(false);
    setSampleNotice("");
  };

  const insertSample = (text: string) => {
    dispatch({ type: "replace", text: normalizeText(text) });
    setCheckedClean(false);
    setStatus("idle");
    setActiveId(null);
    setActiveFlagId(null);
    setPopover(null);
    setOfferState(null);
    setJobs({});
    setNotice(null);
    setSampleNotice("Sample added. Local spelling and repeated-word checks run on the spot; press Check with AI for grammar that needs context.");
    surfaceRef.current?.focus();
  };

  // Dictated text goes in at the caret, or at the end, separated by spaces.
  // When the text is almost full only the words that still fit go in: what the
  // person already wrote is never cut to make room.
  const insertDictation = (spoken: string, keepFocus = false): string | void => {
    const source = keepFocus && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const text = doc.text;
    const at = surfaceRef.current?.caret() ?? text.length;
    const before = text.slice(0, at);
    const after = text.slice(at);
    const formatted = normalizeText(spoken);
    const lead = before && !/\s$/.test(before) && !/^\s/.test(formatted) ? " " : "";
    const trailOf = (words: string) => after && !/^\s/.test(after) && !/\s$/.test(words) ? " " : "";
    const room = MAX_TEXT_LENGTH - text.length - lead.length;
    let fitting = formatted;
    let problem = "";
    if (formatted.length + trailOf(formatted).length > room) {
      fitting = formatted.slice(0, Math.max(0, room - trailOf("").length + 1)).replace(/\s*\S*$/u, "");
      problem = `Not all dictated words fit: a text holds up to ${MAX_TEXT_LENGTH.toLocaleString("en-US")} characters.`;
      if (!fitting.trim()) return problem;
    }
    const trail = trailOf(fitting);
    const insert = lead + fitting + trail;
    textChange.current = { spoken: fitting };
    const next = before + insert + after;
    const caret = before.length + insert.length - trail.length;
    pendingCaret.current = keepFocus ? { position: caret, source } : null;
    // Speaking credit comes from the server's raw transcript, even if this
    // edit introduced words that match the learner's writing targets.
    handleChange(next, false, { start: at + lead.length, end: caret });
    return problem;
  };

  const apply = (id: string, replacement?: string) => {
    const found = doc.suggestions.find((s) => s.id === id);
    if (!found || (replacement !== undefined
      && (found.source !== "local" || !found.candidates?.includes(replacement)))) return;
    const suggestion = replacement === undefined ? found : { ...found, replacement };
    autoCheckRef.current?.disarm();
    const applicable = canApply(doc.text, suggestion);
    const raw = held.suggestions.find((item) => item.id === id);
    const verifiedRewrite = replacement === undefined && raw?.replacement !== suggestion.replacement
      ? suggestion.replacement : undefined;
    dispatch({ type: "apply", id, replacement, verifiedRewrite });
    if (applicable) {
      const fixed = doc.text.slice(0, suggestion.start) + suggestion.replacement + doc.text.slice(suggestion.end);
      const derived = autoCheckRef.current?.recordApplied(doc.text, fixed, [
        { start: suggestion.start, end: suggestion.end, replacement: suggestion.replacement },
      ]);
      // Only a fix from the AI means that the AI has read the sentence. A device
      // fix accepted before the answer leaves the sentence waiting for one.
      if (!derived && suggestion.source === "ai") {
        autoCheckRef.current?.recordChecked(fixed, sentencesTouchedBy(fixed, [{ start: suggestion.start, end: suggestion.start + suggestion.replacement.length }]));
      }
      lastAppliedRef.current = {
        before: doc.text,
        after: fixed,
        edits: [{ start: suggestion.start, end: suggestion.end, replacement: suggestion.replacement }],
        inverseEdits: [{ start: suggestion.start, end: suggestion.start + suggestion.replacement.length, replacement: suggestion.original }],
      };
    }
    setActiveId(null);
    if (!applicable) return;
    showNotice(suggestion.replacement ? `Applied: ${suggestion.replacement}` : "Applied: removed");
    onDecision?.(withServerId(suggestion), "accepted", doc.text);
    reportMistakes([suggestion], doc.text);
    const offer = suggestion.origin === "learning" ? null : offerFromSuggestion(withServerId(suggestion));
    if (offer) setOfferState({ phase: "ask", offer });
    if (sheetOpen && doc.suggestions.length <= 1 && !offer && !offerState) closeSheet();
  };

  const addToDictionary = (id: string) => {
    const suggestion = doc.suggestions.find((s) => s.id === id);
    if (!suggestion || suggestion.source !== "local" || !suggestion.candidates?.length) return;
    if (addPersonalDictionaryWord(suggestion.original) === null) {
      showNotice("This word could not be added to the dictionary.");
      return;
    }
    dispatch({ type: "dismiss", id });
    setActiveId(null);
    showNotice(`Added ${suggestion.original} to your dictionary.`);
  };

  const dismiss = (id: string) => {
    const suggestion = doc.suggestions.find((s) => s.id === id);
    dispatch({ type: "dismiss", id });
    // Remember the dismissal by decision key, in this session at once and on
    // the server for every client.
    const keys = new Set<string>();
    if (suggestion?.decisionKey) keys.add(suggestion.decisionKey);
    const memberIds = (suggestion as { memberIds?: string[] } | undefined)?.memberIds;
    for (const memberId of memberIds ?? []) {
      const member = doc.suggestions.find((s) => s.id === memberId);
      if (member?.decisionKey) keys.add(member.decisionKey);
    }
    for (const key of keys) autoCheckRef.current?.dismiss(key);
    setActiveId(null);
    if (suggestion) {
      showNotice("Dismissed.");
      onDecision?.(withServerId(suggestion), "rejected", doc.text);
    }
    if (sheetOpen && doc.suggestions.length <= 1 && !offerState) closeSheet();
  };

  // Fixes every safe error at once. One Undo puts them all back. Each fix is
  // reported as an accepted decision, like an Apply on its own card.
  const fixAllSafe = () => {
    const plan = planSafeFixes(doc.text, doc.suggestions);
    if (plan.length === 0) return;
    autoCheckRef.current?.disarm();
    dispatch({ type: "applySafe" });
    {
      let fixed = doc.text;
      const touched: Array<{ start: number; end: number }> = [];
      let shift = 0;
      for (const fix of [...plan].sort((a, b) => a.start - b.start)) {
        // As for one fix: a device fix alone does not count as an AI check.
        if (fix.source === "ai") touched.push({ start: fix.start + shift, end: fix.start + shift + fix.replacement.length });
        shift += fix.replacement.length - (fix.end - fix.start);
      }
      for (const fix of [...plan].sort((a, b) => b.start - a.start)) {
        fixed = fixed.slice(0, fix.start) + fix.replacement + fixed.slice(fix.end);
      }
      const sortedPlan = [...plan].sort((a, b) => a.start - b.start);
      const edits = sortedPlan.map((fix) => ({ start: fix.start, end: fix.end, replacement: fix.replacement }));
      let inverseShift = 0;
      const inverseEdits = sortedPlan.map((fix) => {
        const inverse = { start: fix.start + inverseShift, end: fix.start + inverseShift + fix.replacement.length, replacement: fix.original };
        inverseShift += fix.replacement.length - (fix.end - fix.start);
        return inverse;
      });
      const derived = autoCheckRef.current?.recordApplied(doc.text, fixed, edits);
      if (!derived && touched.length > 0) {
        autoCheckRef.current?.recordChecked(fixed, sentencesTouchedBy(fixed, touched));
      }
      lastAppliedRef.current = { before: doc.text, after: fixed, edits, inverseEdits };
    }
    setActiveId(null);
    setPopover(null);
    showNotice(`Fixed ${plan.length} ${plan.length === 1 ? "error" : "errors"}. Undo puts them back.`);
    for (const fix of plan) onDecision?.(withServerId(fix), "accepted", doc.text);
    reportMistakes(plan, doc.text);
  };

  const openPopoverFor = (ids: string[]) => {
    const picked = pickSuggestion(doc.suggestions.filter((s) => ids.includes(s.id)));
    setPopover(picked ? { id: picked.id, via: "pointer" } : null);
    if (picked) setActiveTab(tabForSuggestion(picked));
    // On a touch screen the keyboard would cover the sheet; tapping the text again brings it back.
    if (picked && window.matchMedia("(pointer: coarse)").matches) (document.activeElement as HTMLElement | null)?.blur();
  };

  // Where the keyboard goes after a decision: the next underline, or back to the text.
  const settlePopover = (next: PopoverState, caret: number | null) => {
    setPopover(next);
    if (!next && caret !== null) pendingCaret.current = {
      position: caret,
      source: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    };
  };

  const applyFromPopover = (id: string) => {
    const target = doc.suggestions.find((s) => s.id === id);
    if (!target) return;
    const next = popoverReducer(popover, { type: "decided", applied: true }, doc.suggestions);
    apply(id);
    settlePopover(next, canApply(doc.text, target) ? target.start + target.replacement.length : null);
  };

  const dismissFromPopover = (id: string) => {
    const target = doc.suggestions.find((s) => s.id === id);
    if (!target) return;
    const next = popoverReducer(popover, { type: "decided", applied: false }, doc.suggestions);
    dismiss(id);
    setPopover(next);
    // The text did not change, so the textarea takes the focus back right away.
    if (!next) surfaceRef.current?.focus(popover?.via === "keyboard" ? target.end : undefined);
  };

  const closePopover = (viaKeyboard: boolean) => {
    setPopover(null);
    surfaceRef.current?.focus(viaKeyboard && popoverSuggestion ? popoverSuggestion.end : undefined);
  };

  const stepPopover = (direction: 1 | -1) => setPopover((current) => popoverReducer(current, { type: "step", direction }, doc.suggestions));

  // Alt+Enter in the text opens the popover at the caret, or at the next
  // underline after it. Escape puts an open popover away.
  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing
      && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && popoverId) {
      event.preventDefault();
      setPopover(null);
      return;
    }
    if (event.key !== "Enter" || !event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const target = suggestionForCaret(doc.suggestions, event.currentTarget.selectionStart);
    if (!target) {
      showNotice("Nothing to review yet.");
      return;
    }
    setPopover({ id: target.id, via: "keyboard" });
    setActiveTab(tabForSuggestion(target));
  };

  // Prefer the server's number; otherwise count down locally.
  const noteChecksUsed = useCallback(
    (reported: number | undefined) => {
      setReportedChecksLeft((current) => {
        if (reported !== undefined) return reported;
        const known = current ?? checksLeftProp;
        return known === null ? null : Math.max(0, known - 1);
      });
    },
    [checksLeftProp],
  );

  const autoCheck = useAutoCheck({
    enabled: autoCheckEnabled,
    getText: () => docRef.current.text,
    getCaret: () => surfaceRef.current?.caret() ?? null,
    send: checkSentences ?? (async () => ({ ok: false, reason: "unavailable" as const })),
    onSuggestions: (text, suggestions, remoteIds) => {
      if (remoteIds) for (const [local, remote] of remoteIds) remoteIdsRef.current.set(local, remote);
      if (docRef.current.text === text) dispatch({ type: "receive", source: "ai", forText: text, suggestions: withoutOwnWords(suggestions) });
    },
    onChecksLeft: (n) => { if (n !== undefined) noteChecksUsed(n); },
    onFailure: (reason) => { setStatus(reason === "quota" ? "quota" : reason === "unavailable" ? "unavailable" : "failed"); },
    resolveAllowed,
    sendMemory,
    checkMemory,
    settingsRevision,
  });
  useEffect(() => { autoCheckRef.current = autoCheck; });
  // Every version of the text, also a sample, a draft or a page capture.
  const { observe } = autoCheck;
  useEffect(() => {
    observe(doc.text, textChange.current);
    textChange.current = undefined;
  }, [doc.text, observe]);
  const languageRevision = autoCheck.settingsRevision;
  const leftOut = useMemo(
    () => languageRevision === undefined ? [] : leftOutLanguages(doc.text, checkLanguagesFromRevision(languageRevision)),
    [doc.text, languageRevision],
  );
  const heldBack = useMemo(
    () => languageRevision !== undefined && keepsSecretsFromRevision(languageRevision) && hasSecret(doc.text),
    [doc.text, languageRevision],
  );
  const languageNote = leftOut.length > 0 || heldBack
    ? <>{heldBack ? <HeldBackNote /> : null}<LanguageNote languages={leftOut} /></> : null;

  const setJob = useCallback((id: string, state: SentenceJobState | null) => {
    const updated = { ...jobsRef.current };
    if (state === null) delete updated[id];
    else updated[id] = state;
    jobsRef.current = updated;
    setJobs((current) => {
      const next = { ...current };
      if (state === null) delete next[id];
      else next[id] = state;
      return next;
    });
  }, []);

  // Stage 2: the generator. One whole-sentence check; the existing diff turns it
  // into suggestions that are placed back into the document.
  const reviewSentence = useCallback(
    async (flag: SentenceFlag) => {
      const check = checkWithAiRef.current;
      if (jobsRef.current[flag.id] === "analyzing") return;
      if (!check) {
        setJob(flag.id, "unavailable");
        return;
      }
      if (checksLeft !== null && checksLeft <= 0) {
        setJob(flag.id, "quota");
        return;
      }
      setJob(flag.id, "analyzing");
      let outcome: ProofreadOutcome;
      try {
        const text = docRef.current.text;
        if (text.slice(flag.start, flag.end) !== flag.text) {
          setJob(flag.id, null);
          return;
        }
        if (textIntent) {
          const drop = textIntent.getDropVersion();
          const hash = await hashText(flag.text);
          if (drop !== textIntent.getDropVersion() || docRef.current.text !== text ||
            !textIntent.isAllowed(intentOccurrenceKey(hash, flag.start, flag.end), text)) {
            setJob(flag.id, null);
            return;
          }
        }
        outcome = await check(flag.text);
      } catch {
        outcome = { ok: false, reason: "failed" };
      }
      if (!outcome.ok) {
        setJob(flag.id, outcome.reason);
        return;
      }
      setJob(flag.id, null);
      noteChecksUsed(outcome.checksLeft);
      // Whatever came back, this sentence has been looked at.
      detector.markHandled(flag.id);

      const where = locateSentence(docRef.current.text, flag.text, flag.start);
      if (!where) {
        showNotice("That sentence changed while we were looking at it.");
        return;
      }
      const placed = offsetSuggestions(withoutOwnWords(outcome.suggestions), where.start);
      dispatch({ type: "receiveSentence", sentenceText: flag.text, start: where.start, end: where.end, suggestions: placed });
      if (placed.length === 0) {
        showNotice("Nothing to change in that sentence.");
        return;
      }
    },
    [checksLeft, detector, noteChecksUsed, setJob, showNotice, textIntent],
  );

  const dismissFlag = (id: string) => {
    detector.markHandled(id);
    setActiveFlagId(null);
    setJob(id, null);
    showNotice("Dismissed.");
  };

  // Opening AI is the generator action. One request at a time; closing the
  // phone sheet stops the unsent queue, and failed sentences need an explicit retry.
  useEffect(() => {
    if (activeTab !== "ai" || !checkWithAi || !aiAvailable || status === "pending") return;
    if (railRef.current && getComputedStyle(railRef.current).display === "none") return;
    if (Object.values(jobs).includes("analyzing")) return;
    const next = flags.find((flag) => !reviewedFlags.current.has(flag.id));
    if (!next) return;
    reviewedFlags.current.add(next.id);
    void reviewSentence(next);
  }, [activeTab, sheetOpen, checkWithAi, aiAvailable, flags, jobs, status, reviewSentence]);

  const runLearning = async (retry = false) => {
    const text = docRef.current.text;
    if (!text.trim()) return;
    const cached = learningRequests.current.get(text);
    if (cached && (!retry || cached.status === "pending")) {
      setLearningState({ text, status: cached.status });
      if (cached.suggestions) dispatch({ type: "receiveLearning", forText: text, suggestions: cached.suggestions });
      return;
    }
    if (!learnWithAi || !aiAvailable) {
      setLearningState({ text, status: "unavailable" });
      return;
    }
    const drop = textIntent?.getDropVersion();
    // Ambient learning (opening the tab) only runs on a fully authorized
    // scope; the explicit retry button authorizes its visible scope first.
    if (textIntent) {
      const sentences = await intentSentences(text, hashText).catch(() => null);
      if (!sentences || docRef.current.text !== text || drop !== textIntent.getDropVersion()) {
        setLearningState({ text, status: "unavailable" });
        return;
      }
      const keys = explicitOccurrenceKeys(sentences);
      if (retry) textIntent.grant(text, keys);
      else if (!keys.every((key) => textIntent.isAllowed(key, text))) {
        setLearningState({ text, status: "idle" });
        return;
      }
    }
    learningRequests.current.set(text, { status: "pending" });
    setLearningState({ text, status: "pending" });
    try {
      const result = await learnWithAi(text);
      if (drop !== textIntent?.getDropVersion()) return;
      const status = result.ok ? "ready" : result.reason;
      learningRequests.current.set(text, { status, ...(result.ok ? { suggestions: result.suggestions } : {}) });
      setLearningState((current) => current.text === text ? { text, status } : current);
      if (result.ok && docRef.current.text === text) dispatch({ type: "receiveLearning", forText: text, suggestions: result.suggestions });
    } catch {
      learningRequests.current.set(text, { status: "failed" });
      setLearningState((current) => current.text === text ? { text, status: "failed" } : current);
    }
  };

  const selectTab = (tab: RailTab) => {
    setActiveTab(tab);
    if (tab === "learning") void runLearning();
  };

  const runCheck = async () => {
    if ((!checkWithAi && !autoCheckEnabled) || status === "pending") return;
    const document = normalizeText(doc.text);
    const selection = (textIntent?.scopeEpoch() ?? 0) > 0 && document === doc.text
      ? surfaceRef.current?.selection() : null;
    const text = selection ? document.slice(selection.start, selection.end) : document;
    if (text.trim() === "") return;
    if (document !== doc.text) dispatch({ type: "edit", text: document });
    setSampleNotice("");
    setStatus("pending");
    setActiveTab("ai");
    const drop = textIntent?.getDropVersion();
    if (textIntent) {
      const sentences = await intentSentences(document, hashText).catch(() => null);
      if (drop !== textIntent.getDropVersion() || normalizeText(docRef.current.text) !== document) {
        setStatus("idle");
        return;
      }
      if (sentences) textIntent.grant(document, explicitOccurrenceKeys(selection
        ? sentences.filter(({ start, end }) => start >= selection.start && end <= selection.end) : sentences));
    }
    if (autoCheckEnabled && !selection) {
      const sent = await autoCheck.checkNow();
      // A failure reported during the check stays on screen.
      setStatus((current) => current === "pending" ? "idle" : current);
      if (!sent) setCheckedClean(false);
      return;
    }
    if (autoCheckEnabled && selection) {
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      if (words < 3) {
        setStatus("idle");
        return;
      }
      await autoCheck.checkSelection(selection.start, selection.end);
      setStatus((current) => current === "pending" ? "idle" : current);
      return;
    }
    if (!checkWithAi) {
      setStatus("idle");
      return;
    }
    let outcome: ProofreadOutcome;
    try {
      outcome = await checkWithAi(text, false);
    } catch {
      outcome = { ok: false, reason: "failed" };
    }
    if (drop !== textIntent?.getDropVersion()) return;
    if (outcome.ok) {
      lastManualCheck.current = text;
      const found = withoutOwnWords(outcome.suggestions);
      if (selection) {
        dispatch({ type: "receiveSentence", sentenceText: text, ...selection, suggestions: offsetSuggestions(found, selection.start) });
      } else {
        dispatch({ type: "receive", source: "ai", forText: text, suggestions: found });
      }
      setStatus("idle");
      setCheckedClean(!selection && found.length === 0);
      noteChecksUsed(outcome.checksLeft);
      // The whole text was just looked at; sentence badges for it would repeat that.
      for (const flag of detector.flagsFor(document, holdRanges, localRanges)) {
        if (!selection || (flag.start >= selection.start && flag.end <= selection.end)) detector.markHandled(flag.id);
      }
    } else {
      setStatus(outcome.reason === "quota" ? "quota" : outcome.reason === "unavailable" ? "unavailable" : "failed");
    }
  };

  // Without a cloud checker wired in, the button explains instead of pretending.
  let effectiveStatus: CheckStatus = (checkWithAi || checkSentences) && aiAvailable ? (unlimitedChecks && status === "quota" ? "idle" : status) : "unavailable";
  if (effectiveStatus === "idle" && checksLeft !== null && checksLeft <= 0) effectiveStatus = "quota";
  if (autoCheck.checking && effectiveStatus === "idle") effectiveStatus = "pending";

  const textIsEmpty = doc.text.trim() === "";
  const hasContent = doc.text !== "";

  const startPractice = async (offer: PracticeOffer, familiarity: Familiarity) => {
    setOfferState({ phase: "saving", offer });
    let saved = true;
    if (onStartPractice) {
      try {
        saved = await onStartPractice(offer, familiarity);
      } catch {
        saved = false;
      }
    }
    setOfferState({ phase: saved ? "started" : "error", offer });
  };

  const offerSlot = offerState ? (
    offerState.phase !== "started" ? (
      <TryYourselfCard
        saveOnly
        offer={offerState.offer}
        status={offerState.phase === "saving" ? "saving" : offerState.phase === "error" ? "error" : "idle"}
        onStart={(familiarity) => void startPractice(offerState.offer, familiarity)}
        onSkip={() => {
          setOfferState(null);
          showNotice("Skipped.");
        }}
      />
    ) : (
      <section aria-label="Practice ready" className="rounded-tile border border-success/40 bg-success-soft p-3 text-sm text-success">
        <p className="font-semibold">Added to your practice list.</p>
        <p className="mt-1">
          <button
            type="button"
            onClick={() => setOfferState(null)}
            className="ml-3 font-medium underline underline-offset-2"
          >
            Hide
          </button>
        </p>
      </section>
    )
  ) : null;

  return (
    <div ref={containerRef} className="@container relative mx-auto h-full w-full max-w-6xl">
      <h1 className="sr-only">Editor</h1>
      <div className="grid h-full grid-cols-1 grid-rows-[minmax(0,1fr)_auto] @3xl:grid-cols-[minmax(0,1fr)_22.5rem]">
        <div className="flex min-h-0 flex-col px-4 pt-3 pb-3 @3xl:pr-3">
          <div className="flex shrink-0 items-center justify-between gap-3 pb-2">
            <p role="status" aria-live="polite" className={sampleNotice ? "text-sm text-ink-muted" : "sr-only"}>
              {sampleNotice}
            </p>
            <div className="flex items-start gap-2">
              {dictate ? <DictateButton dictate={dictate} disabled={!aiAvailable} keysOnServer={keysOnServer} onText={insertDictation} /> : null}
              <SamplePicker onSelect={insertSample} hasText={hasContent} />
            </div>
          </div>
          <WritingSurface
            value={doc.text}
            suggestions={doc.suggestions}
            activeId={popoverId ?? activeId}
            activeFlagId={activeFlagId}
            onChange={handleChange}
            onTextClick={openPopoverFor}
            onEditorKeyDown={handleEditorKeyDown}
            onLayoutChange={popoverId ? bumpLayout : undefined}
            handleRef={surfaceRef}
            nearLimit={doc.text.length >= MAX_TEXT_LENGTH * 0.8}
          />
          <EdgeWordsLine words={edgeWords} text={doc.text} assisted={doc.assisted} />
        </div>

        <div className="col-start-1 row-start-2">
          {popoverSuggestion ? (
            <InlinePopover
              suggestion={popoverSuggestion}
              text={doc.text}
              index={sortedIndex(doc.suggestions, popoverSuggestion.id)}
              count={doc.suggestions.length}
              via={popoverVia}
              getAnchor={getPopoverAnchor}
              reveal={revealPopoverWord}
              layoutKey={layoutTick}
              onApply={applyFromPopover}
              onDismiss={dismissFromPopover}
              onStep={stepPopover}
              onClose={closePopover}
              onLost={lostPopover}
            />
          ) : null}
          <CheckBar
            status={effectiveStatus}
            checksLeft={checksLeft}
            textIsEmpty={textIsEmpty}
            length={doc.text.length}
            suggestionCount={doc.suggestions.length + flags.length + independent.length}
            detectStatus={detectEnabled ? detectStatus : "idle"}
            onCheck={runCheck}
            onOpenSheet={openSheet}
            localCheckStatus={localCheckStatus}
            providerPause={providerPause}
            localModelNote={localModelNote}
            keysOnServer={keysOnServer}
            keyProblem={keyProblem}
            languageNote={languageNote}
          />
        </div>

        {sheetOpen ? (
          <button
            ref={scrimRef}
            type="button"
            aria-hidden="true"
            tabIndex={-1}
            onClick={closeSheet}
            className="absolute inset-0 z-20 bg-ink/40 @3xl:hidden"
          />
        ) : null}

        <aside
          ref={railRef}
          role={sheetModal ? "dialog" : undefined}
          aria-modal={sheetModal ? true : undefined}
          aria-label="Suggestions"
          className={
            "min-h-0 flex-col bg-card @3xl:static @3xl:z-auto @3xl:row-span-2 @3xl:row-start-1 @3xl:col-start-2 @3xl:flex @3xl:max-h-none @3xl:rounded-none @3xl:border-0 @3xl:border-l @3xl:border-line @3xl:bg-surface/70 @3xl:shadow-none " +
            (sheetOpen
              ? "absolute inset-x-0 bottom-0 z-30 flex max-h-[65%] rounded-t-card border border-b-0 border-line shadow-lift"
              : "hidden")
          }
        >
          <SuggestionRail
            activeTab={activeTab}
            onTabChange={selectTab}
            learningExpressions={independent}
            learningStatus={learningState.text === doc.text ? learningState.status : "idle"}
            learningListFailed={learningListFailed}
            onRetryLearning={() => void runLearning(true)}
            onRetryAi={() => {
              for (const flag of flags) {
                if (jobs[flag.id] === "failed") {
                  reviewedFlags.current.delete(flag.id);
                  setJob(flag.id, null);
                }
              }
            }}
            practiceHref={practiceHref}
            suggestions={doc.suggestions}
            flags={flags}
            jobs={jobs}
            activeFlagId={activeFlagId}
            autoDetect={detectEnabled}
            text={doc.text}
            activeId={activeId}
            canUndo={undoAvailable}
            safeCount={safeCount}
            notice={notice}
            textIsEmpty={!hasContent}
            checkedClean={checkedClean}
            grammarNote={grammarNote && onGrammarNotForMe ? <GrammarNote onNotForMe={onGrammarNotForMe} /> : null}
            slot={offerSlot}
            slotKey={offerState ? `${offerState.offer.suggestionId}:${offerState.phase}` : undefined}
            onActivate={setActiveId}
            onDeactivate={(id) => setActiveId((current) => (current === id ? null : current))}
            onFocusCard={(id) => surfaceRef.current?.reveal(id)}
            onApply={apply}
            onDismiss={dismiss}
            onAddToDictionary={addToDictionary}
            onActivateFlag={setActiveFlagId}
            onDeactivateFlag={(id) => setActiveFlagId((current) => (current === id ? null : current))}
            onDismissFlag={dismissFlag}
            onFixAll={fixAllSafe}
            onUndo={undo}
            onClose={sheetOpen ? closeSheet : undefined}
            languageNote={languageNote}
          />
        </aside>
      </div>
    </div>
  );
}
