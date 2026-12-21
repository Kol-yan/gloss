"use client";

import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BrandLockup, BrandedText } from "@/components/brand";
import { GuestSessionRecovery } from "@/components/invite-required";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/api/use-access";
import { bootstrapGuestAccess, newRequestId } from "@/features/api/client";
import { KeyEntryPanel, LocalDesktopPanel } from "@/features/api/access-gate";
import { ONBOARDING_LEVEL_GROUP_LIST, type OnboardingLevelGroup, type WordCheckAnswer, type WordCheckResponse } from "@/shared/contracts";
import { getPracticeLanguageOptions, normalizeLanguageCode, practiceLanguageLabel } from "@/shared/practice-languages";
import { onboardingClient, type OnboardingClient } from "./client";
import { nextCardIndex } from "./word-check-flow";
import { createPracticeHandoff, type PracticeHandoff, type PracticeHandoffPhase } from "./practice-handoff";
import { WordLine } from "./word-line";
import "./onboarding.css";

export const ONBOARDING_STEPS = ["welcome", "level", "check", "map", "ready"] as const;
export type OnboardingStep = typeof ONBOARDING_STEPS[number];
const ANSWERS: { value: WordCheckAnswer; label: string }[] = [
  { value: "use", label: "I use it" },
  { value: "know_unused", label: "I know it but don't use it" },
  { value: "not_sure", label: "Not sure" },
  { value: "new", label: "New to me" },
];
const TITLES: Record<OnboardingStep, string> = {
  welcome: "Welcome", level: "Level", check: "Word check", map: "Word map", ready: "Practice",
};

// The server contract uses this ASCII sentinel for "No translation".
export const NO_TRANSLATION_LANGUAGE = "none";

/**
 * The browser language is read through useSyncExternalStore so server markup
 * stays deterministic and hydration picks up the real locale afterwards.
 */
function subscribeToBrowserLanguage(): () => void {
  return () => {};
}

function subscribeToHydration(): () => void {
  return () => {};
}

/**
 * A saved learner preference wins over the browser language. With no
 * preference, the browser language is normalized and becomes the selection.
 */
export function resolveTranslationLanguage(
  preference: string | null | undefined,
  browserLocale: string | null | undefined,
): string {
  // A saved preference always wins, including an explicit "en" saved by an
  // earlier flow: valid old settings are preserved as stored.
  if (typeof preference === "string" && preference.trim().length > 0) {
    return preference === NO_TRANSLATION_LANGUAGE
      ? NO_TRANSLATION_LANGUAGE
      : normalizeLanguageCode(preference);
  }
  // With no saved preference the browser language is only a hint. An
  // English browser would preselect "translate into English" for someone
  // learning English, which is never a real choice, so fall back to no
  // translation and let the learner pick a language (or confirm none).
  const hinted = normalizeLanguageCode(browserLocale);
  return hinted === "en" ? NO_TRANSLATION_LANGUAGE : hinted;
}

type OnboardingLevelDraft = {
  learnerId: string;
  level: OnboardingLevelGroup;
  translationLanguage: string;
  step: "welcome" | "level";
};

function onboardingLevelDraftKey(learnerId: string): string {
  return `gloss.onboarding.level-draft:${learnerId}`;
}

function readOnboardingLevelDraft(learnerId: string): OnboardingLevelDraft | null {
  try {
    const stored = window.sessionStorage.getItem(onboardingLevelDraftKey(learnerId));
    if (!stored) return null;
    const value = JSON.parse(stored) as Partial<OnboardingLevelDraft>;
    const validLevel = ONBOARDING_LEVEL_GROUP_LIST.some(option => option.group === value.level);
    const validLanguage = typeof value.translationLanguage === "string" &&
      (value.translationLanguage === NO_TRANSLATION_LANGUAGE || /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value.translationLanguage));
    if (value.learnerId !== learnerId || !validLevel || !validLanguage
        || (value.step !== "welcome" && value.step !== "level")) {
      window.sessionStorage.removeItem(onboardingLevelDraftKey(learnerId));
      return null;
    }
    return value as OnboardingLevelDraft;
  } catch {
    return null;
  }
}

function writeOnboardingLevelDraft(draft: OnboardingLevelDraft): void {
  try {
    window.sessionStorage.setItem(onboardingLevelDraftKey(draft.learnerId), JSON.stringify(draft));
  } catch {
    // The live form stays usable when browser storage is unavailable.
  }
}

function clearOnboardingLevelDraft(learnerId: string | undefined): void {
  if (!learnerId) return;
  try {
    window.sessionStorage.removeItem(onboardingLevelDraftKey(learnerId));
  } catch {
    // Browser storage can be unavailable in private contexts.
  }
}

export function OnboardingSignIn() {
  const router = useRouter();
  const [unavailable, setUnavailable] = useState(false);
  const [starting, setStarting] = useState(false);
  const hydrated = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [turnstileConfigured, setTurnstileConfigured] = useState(false);
  const [localDesktop, setLocalDesktop] = useState(false);
  const { session } = useAccess();
  useEffect(() => { if (session) router.refresh(); }, [session, router]);
  const startAsGuest = async () => {
    if (starting) return;
    setStarting(true);
    const result = await bootstrapGuestAccess();
    if (result.kind === "ready") {
      router.refresh();
      return;
    }
    setUnavailable(true);
    setLocalDesktop(result.kind === "local_desktop");
    setTurnstileConfigured(result.kind === "turnstile");
    setStarting(false);
  };
  return <div className="onboarding-page"><section className="onboarding-window" data-hydrated={hydrated ? "true" : undefined}>
    <header className="onb-header"><Link href="/" aria-label="gloss, home"><BrandLockup /></Link></header>
    <div className="onb-content">
      {unavailable
        ? localDesktop
          ? <LocalDesktopPanel />
          : <KeyEntryPanel
              heading="Continue with your own OpenRouter key"
              lede={turnstileConfigured
                ? "Free guest access needs verification in this browser. Add your own OpenRouter key to continue."
                : "Free guest access is unavailable right now. Add your own OpenRouter key to start the word check."}
              onReady={() => router.refresh()}
            />
        : <>
            <h1>Your guest session isn&apos;t available.</h1>
            <p className="onb-lede">Start a new guest workspace to continue. Saved work from the earlier session stays private.</p>
            <Button variant="primary" pending={starting} onClick={() => void startAsGuest()}>
              {starting ? "Starting as a guest…" : "Start over as a guest"}
            </Button>
          </>}
    </div>
  </section></div>;
}

function InfoTip({ title, children }: { title: string; children: React.ReactNode }) {
  const id = useId();
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = pinned || hovered || focused;
  return <span className="onb-tip-anchor" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
    <button type="button" className="onb-info" aria-label={title} aria-expanded={open} aria-describedby={open ? id : undefined}
      onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setPinned(false); }} onClick={() => setPinned(value => !value)} onKeyDown={e => { if (e.key === "Escape") { setPinned(false); setHovered(false); setFocused(false); } }}>ⓘ</button>
    {open && <span className="onb-tip" id={id} role="tooltip"><strong>{title}</strong>{children}</span>}
  </span>;
}

export function Onboarding({ client = onboardingClient, initialRound = null, initialStep = "welcome", initialTranslationLanguage, learnerId }: {
  client?: OnboardingClient; initialRound?: WordCheckResponse | null; initialStep?: OnboardingStep;
  // Saved learner preference; the browser language is the fallback.
  initialTranslationLanguage?: string | null;
  learnerId?: string;
}) {
  const router = useRouter();
  const [step, setStep] = useState<OnboardingStep>(initialStep);
  const [level, setLevel] = useState<OnboardingLevelGroup>("advanced");
  // Rendered without a browser locale so server and client markup agree; the
  // subscription applies the real locale after hydration.
  const browserLocale = useSyncExternalStore(
    subscribeToBrowserLanguage,
    () => navigator.language,
    () => null,
  );
  const [chosenTranslationLanguage, setChosenTranslationLanguage] = useState<string | null>(null);
  const translationLanguage = chosenTranslationLanguage ??
    resolveTranslationLanguage(initialTranslationLanguage, browserLocale);
  const translationFieldId = useId();
  const translationOptions = useMemo(() => {
    const options = getPracticeLanguageOptions(browserLocale);
    if (translationLanguage !== NO_TRANSLATION_LANGUAGE &&
        !options.some(option => option.code === translationLanguage)) {
      options.unshift({
        code: translationLanguage,
        label: browserLocale ? practiceLanguageLabel(translationLanguage) : translationLanguage,
      });
    }
    return options;
  }, [browserLocale, translationLanguage]);
  const [round, setRound] = useState<WordCheckResponse | null>(initialRound);
  const [index, setIndex] = useState(() => Math.max(0, initialRound?.entries.findIndex(entry => entry.answer === null) ?? 0));
  const [answer, setAnswer] = useState<WordCheckAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sessionLost, setSessionLost] = useState(false);
  const lock = useRef(false);
  const mounted = useRef(true);
  const practicePreparationRequestId = useRef<string | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const handoff = useRef<PracticeHandoff | null>(null);
  const [handoffPhase, setHandoffPhase] = useState<PracticeHandoffPhase>("idle");
  const current = round?.entries[index];
  const selectedAnswer = answer ?? current?.answer ?? null;
  const readyEntries = round?.entries.filter(entry => entry.answer === "know_unused") ?? [];
  const readyWords = readyEntries.slice(0, 3).map(entry => entry.text);
  const hasReady = readyWords.length > 0;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => () => handoff.current?.dispose(), []);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [step]);
  useEffect(() => {
    if (!learnerId) return;
    if (initialRound) {
      clearOnboardingLevelDraft(learnerId);
      return;
    }
    const draft = readOnboardingLevelDraft(learnerId);
    if (!draft) return;
    const frame = window.requestAnimationFrame(() => {
      setLevel(draft.level);
      setChosenTranslationLanguage(draft.translationLanguage);
      setStep(draft.step);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [initialRound, learnerId]);
  useEffect(() => {
    const addOnboardingHistoryEntry = () => {
      window.history.pushState({ ...(window.history.state ?? {}), onboarding: true }, "", window.location.href);
    };
    const keepBrowserBackInsideOnboarding = () => {
      if (window.location.pathname !== "/onboarding") {
        window.history.pushState({ ...(window.history.state ?? {}), onboarding: true }, "", "/onboarding");
        router.replace("/onboarding");
        return;
      }
      addOnboardingHistoryEntry();
    };
    addOnboardingHistoryEntry();
    window.addEventListener("popstate", keepBrowserBackInsideOnboarding);
    return () => window.removeEventListener("popstate", keepBrowserBackInsideOnboarding);
  }, [router]);

  const go = (next: OnboardingStep) => { setError(null); setStep(next); };
  const run = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(null);
    try { await action(); }
    catch { if (mounted.current) setError("We couldn't save that. Please try again."); }
    finally { lock.current = false; if (mounted.current) setBusy(false); }
  };
  const startPracticePreparation = () => {
    if (practicePreparationRequestId.current) return;
    const requestId = newRequestId();
    practicePreparationRequestId.current = requestId;
    void client.preparePractice({ requestId, size: 8 }).catch(() => undefined);
  };
  const loadCheck = (choice: OnboardingLevelGroup) => run(async () => {
    const chosen = await client.level(choice, translationLanguage);
    if (!mounted.current) return;
    if (!chosen.ok) {
      if (chosen.code === "unauthorized") setSessionLost(true);
      else setError(chosen.message);
      return;
    }
    const result = await client.round();
    if (!mounted.current) return;
    if (!result.ok) {
      if (result.code === "unauthorized") setSessionLost(true);
      else setError(result.message);
      return;
    }
    setRound(result.data); setAnswer(null);
    clearOnboardingLevelDraft(learnerId);
    const next = result.data.entries.findIndex(entry => entry.answer === null);
    setIndex(Math.max(0, next));
    if (next < 0) startPracticePreparation();
    go(next < 0 ? "map" : "check");
  });
  // Selecting an answer submits it immediately. Revisiting an answered card
  // corrects the round answer and the estimate, then moves to the next card in
  // order; the engine keeps the word's first answer on its own row.
  const submitAnswer = (value: WordCheckAnswer) => {
    if (!current || !round) return;
    const card = current;
    const cardIndex = index;
    const wasAnswered = card.answer !== null;
    void run(async () => {
      setAnswer(value);
      const result = await client.answer([{ id: card.id, answer: value }]);
      if (!mounted.current) return;
      if (!result.ok) {
        if (result.code === "unauthorized") setSessionLost(true);
        else setError(result.message);
        setAnswer(value);
        return;
      }
      const entries = round.entries.map(entry => entry.id === card.id ? { ...entry, answer: value } : entry);
      const next = nextCardIndex(entries, cardIndex, wasAnswered);
      setRound({ ...round, entries, answered: entries.filter(entry => entry.answer !== null).length, completed: next < 0, level: result.data.level });
      setAnswer(null);
      if (next < 0) {
        startPracticePreparation();
        go("map");
      } else { setIndex(next); heading.current?.focus({ preventScroll: true }); }
    });
  };
  const choose = (value: WordCheckAnswer) => {
    if (busy || sessionLost) return;
    setAnswer(value);
    submitAnswer(value);
  };
  const onKeyboardChoice = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (sessionLost || event.repeat || event.altKey || event.ctrlKey || event.metaKey || target?.isContentEditable || /TEXTAREA|SELECT/.test(target?.tagName ?? "")) return;
    const choice = ANSWERS[Number(event.key) - 1];
    if (choice) { event.preventDefault(); choose(choice.value); }
  });
  useEffect(() => {
    if (step !== "check" || busy || sessionLost) return;
    window.addEventListener("keydown", onKeyboardChoice);
    return () => window.removeEventListener("keydown", onKeyboardChoice);
  }, [busy, sessionLost, step]);
  // The map's one action starts the closing morph. Its real end completes onboarding and opens practice,
  // unless no words are on the line: then the learner confirms with Open practice.
  const getHandoff = (): PracticeHandoff => {
    handoff.current ??= createPracticeHandoff({
      complete: () => client.complete(),
      open: () => { router.replace("/practice"); router.refresh(); },
      report: view => {
        setHandoffPhase(view.phase);
        setBusy(view.phase === "saving");
        setError(view.message);
        setSessionLost(view.sessionLost);
      },
    });
    return handoff.current;
  };
  const startPractice = () => { getHandoff().start({ autoOpen: hasReady }); go("ready"); };
  const morphEnded = () => handoff.current?.morphEnded();
  const chooseLevel = (choice: OnboardingLevelGroup) => {
    setLevel(choice);
    if (learnerId) writeOnboardingLevelDraft({ learnerId, level: choice, translationLanguage, step: "level" });
  };
  const chooseTranslationLanguage = (language: string) => {
    setChosenTranslationLanguage(language);
    if (learnerId) writeOnboardingLevelDraft({ learnerId, level, translationLanguage: language, step: "level" });
  };
  const chooseUnsureLevel = () => {
    setLevel("unsure");
    if (learnerId) writeOnboardingLevelDraft({ learnerId, level: "unsure", translationLanguage, step: "level" });
    void loadCheck("unsure");
  };
  const next = () => {
    if (step === "welcome") {
      if (learnerId) writeOnboardingLevelDraft({ learnerId, level, translationLanguage, step: "level" });
      go("level");
    }
    else if (step === "level") void loadCheck(level);
    else if (step === "map") startPractice();
    else getHandoff().open();
  };
  const back = () => {
    if (step === "level") {
      if (learnerId) writeOnboardingLevelDraft({ learnerId, level, translationLanguage, step: "welcome" });
      go("welcome");
    }
    else if (step === "check") {
      setAnswer(null);
      if (index > 0) setIndex(index - 1); else go("level");
    }
    else if (step === "map") { setIndex(Math.max(0, (round?.entries.length ?? 1) - 1)); setAnswer(null); go("check"); }
    else if (step === "ready") { handoff.current?.reset(); go("map"); }
  };
  // While the closing morph runs or the save is in flight, the learner cannot step back or press the action again.
  const closingStep = step === "ready" && (handoffPhase === "morphing" || handoffPhase === "saving" || handoffPhase === "opened");
  const morphing = step === "ready" && handoffPhase === "morphing";
  const nextLabel = step === "welcome" ? "Get started" : step === "level" ? "Continue" : hasReady ? "Start first practice" : "Open practice";

  return <div className="onboarding-page">
    <section className="onboarding-window" aria-label="Get started with gloss" data-step={step} aria-busy={busy}>
      <header className="onb-header"><Link href="/" aria-label="gloss, home"><BrandLockup /></Link><span className="onb-step-label">{TITLES[step]}</span></header>
      <div className="onb-content" ref={heading} tabIndex={-1}>
        {step === "welcome" && <><h1>Nice to meet you.</h1><p className="onb-lede is-ink">Turn the words you know into words you use.</p><WordLine mode="welcome" /></>}
        {step === "level" && <><h1>What&apos;s your English level?</h1><p className="onb-lede">We&apos;ll pick words for a short check.</p>
          <fieldset className="onb-list"><legend className="sr-only">Your English level</legend>{ONBOARDING_LEVEL_GROUP_LIST.filter(option => option.group !== "unsure").map(option => <label className={`onb-row ${level === option.group ? "is-selected" : ""}`} key={option.group}>
            <input type="radio" name="level" value={option.group} checked={level === option.group} onChange={() => chooseLevel(option.group)} disabled={busy || sessionLost} /><span className="onb-radio" /><span className="onb-text">{option.label}</span><span className="onb-code">{option.rangeLabel}</span>
          </label>)}</fieldset>
          <div className="onb-field">
            <label className="onb-field-label" htmlFor={translationFieldId}>Your language</label>
            <p className="onb-field-hint">Practice can show word meanings in this language.</p>
            <select id={translationFieldId} className="onb-select" name="translation-language" value={translationLanguage} onChange={event => chooseTranslationLanguage(event.target.value)} disabled={busy || sessionLost}>
              {translationOptions.map(option => <option key={option.code} value={option.code}>{option.label}</option>)}
              <option value={NO_TRANSLATION_LANGUAGE}>No translation</option>
            </select>
          </div>
          <button className="onb-quiet" type="button" disabled={busy || sessionLost} onClick={chooseUnsureLevel}>Not sure? The word check will tell.</button>
        </>}
        {step === "check" && current && round && <>
          <h1 className="sr-only">Word check</h1><div className="check-progress" role="progressbar" aria-label="Word check progress" aria-valuemin={0} aria-valuemax={round.roundSize} aria-valuenow={round.answered}>
            {round.entries.map((entry, i) => <span key={entry.id} className={`check-seg ${entry.answer ? "is-done" : i === index ? "is-current" : ""}`} />)}
          </div><p className="check-ask">Do you use this word?<InfoTip title="Why it matters">Your answers show your level and which words we start with.</InfoTip><span className="check-count">{index + 1}/{round.roundSize}</span></p>
          <div className="check-hero"><span className="check-word">{current.text}</span><VocabularyPronunciation text={current.text} ipa={current.ipa} /></div>
          <p className="check-example">{current.example ?? current.definition}</p>
          <fieldset className="onb-list"><legend className="sr-only">Do you use this word?</legend>{ANSWERS.map((option, i) => <label key={option.value} className={`onb-row ${selectedAnswer === option.value ? "is-selected" : ""}`}>
            <input type="radio" name="word-answer" value={option.value} checked={selectedAnswer === option.value} onChange={() => choose(option.value)} onClick={() => { if (selectedAnswer === option.value) choose(option.value); }} disabled={busy || sessionLost} /><span className="onb-key" aria-hidden="true">{i + 1}</span><span className="onb-text">{option.label}</span>
          </label>)}</fieldset>
        </>}
        {(step === "map" || step === "ready") && <>
          <h1>{step === "map" ? "Your starting words are ready" : hasReady ? "Your first practice is ready" : "You're all set"}</h1>
          <WordLine mode={step === "map" ? "map" : "ready"} words={readyWords} onMorphEnd={step === "ready" ? morphEnded : undefined} />
          {step === "ready"
            ? <p className="onb-lede ready-lede">{readyEntries.length >= 8 ? "8 words, about 6 minutes. We start with the words on the line." : hasReady ? "We start with the words on the line." : "Add words while you write, then come back to practice."}</p>
            : hasReady
              ? <p className="onb-legend"><span className="legend-line" aria-hidden="true" /><span><b>On the line:</b> words you know but don&apos;t use yet. We start with them.<InfoTip title="Why these first?">You already understand them, so a little practice moves them into use.</InfoTip></span></p>
              : <p className="onb-legend">Your answers give us a starting point. We&apos;ll find more words to practice as you write.</p>}
        </>}
      </div>
      {sessionLost ? <GuestSessionRecovery className="onb-error" /> : error && <p className="onb-error" role="alert"><BrandedText text={error} /></p>}
      <footer className="onb-actions">
        {step !== "welcome" && !closingStep && <button className="onb-back" type="button" onClick={back} disabled={busy || sessionLost}>Back</button>}
        {step !== "check" && !morphing && handoffPhase !== "opened" && <button className="onb-next" type="button" onClick={next} disabled={busy || sessionLost}>{busy ? "Saving…" : nextLabel}</button>}
      </footer>
    </section>
  </div>;
}
