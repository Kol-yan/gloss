"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { BrandName } from "@/components/brand";
import { DemoSpentNotice, GuestSessionRecovery, PracticeNeedsKeyNotice } from "@/components/invite-required";
import { serverHasNoKey } from "@/features/editor/cloud-access";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import { PracticeSummary, RoundAdvice } from "@/components/practice-summary";
import { StatusLine } from "@/components/status-line";
import { Button } from "@/components/ui/button";
import {
  answerGrammarRewrite,
  getGrammarRewrite,
  getMe,
  skipGrammarRewrite,
  isAiOff,
  isQuota,
  isUnauthorized,
  newRequestId,
  transcribe,
  type ApiFailure,
  type ApiResult,
} from "@/features/api/client";
import { VoiceAnswerField } from "./voice-answer-field";
import { GrammarRewrite } from "./grammar-rewrite";
import type { GrammarRewriteAnswerResponse, GrammarRewriteTask } from "@/shared/contracts";
import type { VoiceFieldState } from "@/features/speech/voice-answer-state";
import { setupVoiceReason, type Transcribe } from "@/features/speech/types";
import { useAccess } from "@/features/api/use-access";
import { DEMO_USED_UP, NO_SERVER_MODEL, practiceKeyCopy, SERVER_KEY_PLACE, type KeySource } from "@/shared/provider-key-copy";
import { KeyHint } from "./key-hint";
import { useLoad } from "@/features/api/use-load";
import {
  type PracticeSessionAnswerView,
  type PracticeFamiliarityRating,
  type PracticeFeedbackAction,
  type PracticeReaction,
  type PracticeSessionExercise,
  type PracticeSessionFinishResponse,
  type PracticeSessionReadiness,
} from "@/shared/contracts";
import { HELD_BACK_MESSAGE } from "@/shared/writing/secrets";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import {
  createFixturePracticeClient,
  fixtureReactionLabels,
  fixtureSessionId,
  practiceFixtureHintSteps,
  practiceFixtureAdviceId,
  practiceFixtureErrorSummaryWords,
  practiceFixtureExercises,
  practiceFixtureLongSummaryWords,
  practiceFixtureMixedWords,
  practiceFixtureSummaryWords,
  rungFourVariantFixture,
  type PracticeFixtureName,
} from "@/lib/practice-session-fixtures";
import { exampleSegments } from "@/lib/example-segments";
import { clearPracticeSessionHints } from "@/lib/practice-hint-cache";
import { livePracticeSessionClient, type PracticeSessionClient } from "@/lib/practice-session-client";
import "./practice-session.css";

const styles = {
  accessScreen: "practice-session-access-screen",
  answerBody: "practice-session-answer-body",
  answerScreen: "practice-session-answer-screen",
  endActions: "practice-session-end-actions",
  endLine: "practice-session-end-line",
  endScreen: "practice-session-end-screen",
  endTitle: "practice-session-end-title",
  errorActions: "practice-session-error-actions",
  errorScreen: "practice-session-error-screen",
  example: "practice-session-example",
  eyebrow: "practice-session-eyebrow",
  footer: "practice-session-footer",
  footerAnswer: "practice-session-footer-answer",
  fallbackNote: "practice-session-fallback-note",
  wordOfDay: "practice-session-word-of-day",
  situation: "practice-session-situation",
  hero: "practice-session-hero",
  hintText: "practice-session-hint-text",
  promptDisclosure: "practice-session-prompt-disclosure",
  instruction: "practice-session-instruction",
  invite: "practice-session-invite",
  loadingContent: "practice-session-loading-content",
  loadingLine: "practice-session-loading-line",
  meaningCue: "practice-session-meaning-cue",
  meaning: "practice-session-meaning",
  notice: "practice-session-notice",
  optionNumber: "practice-session-option-number",
  progressHeader: "practice-session-progress-header",
  topRow: "practice-session-top-row",
  promptText: "practice-session-prompt-text",
  primaryButton: "practice-session-primary-button",
  pronunciation: "practice-session-pronunciation",
  quietButton: "practice-session-quiet-button",
  quietLink: "practice-session-quiet-link",
  recallField: "practice-session-recall-field",
  resultLabel: "practice-session-result-label",
  returns: "practice-session-returns",
  sectionLabel: "practice-session-section-label",
  translation: "practice-session-translation",
  hintList: "practice-session-hint-list",
  hintItem: "practice-session-hint-item",
  hintLabel: "practice-session-hint-label",
  keyboardHelp: "practice-session-keyboard-help",
  feedbackSummary: "practice-session-feedback-summary",
  checklist: "practice-session-checklist",
  checklistItem: "practice-session-checklist-item",
  familiarityOptions: "practice-session-familiarity-options",
  familiarityScreen: "practice-session-familiarity-screen",
  familiarityTitle: "practice-session-familiarity-title",
  familiarityWord: "practice-session-familiarity-word",
  familiarityText: "practice-session-familiarity-text",
  familiarityHint: "practice-session-familiarity-hint",
  secondaryActions: "practice-session-secondary-actions",
  secondaryButton: "practice-session-secondary-button",
  segment: "practice-session-segment",
  segmentCurrent: "practice-session-segment-current",
  segmentDone: "practice-session-segment-done",
  segmentedProgress: "practice-session-segmented-progress",
  sessionBody: "practice-session-session-body",
  sessionForm: "practice-session-session-form",
  sessionNavigation: "practice-session-session-navigation",
  exitLink: "practice-session-exit-link",
  denseContent: "practice-session-dense-content",
  srOnly: "practice-session-sr-only",
  viewport: "practice-session-viewport",
  window: "practice-session-window",
  word: "practice-session-word",
  wordRow: "practice-session-word-row",
  exerciseWord: "practice-session-exercise-word",
  fieldLabel: "practice-session-field-label",
  verdictBand: "practice-session-verdict-band",
  verdictCorrect: "practice-session-verdict-correct",
  verdictAlmost: "practice-session-verdict-almost",
  verdictWrong: "practice-session-verdict-wrong",
  verdictUnknown: "practice-session-verdict-unknown",
  verdictIcon: "practice-session-verdict-icon",
  keyCap: "practice-session-key-cap",
  tagGotIt: "practice-session-tag-got-it",
  tagFix: "practice-session-tag-fix",
  tagPolish: "practice-session-tag-polish",
  pronunciationInline: "practice-session-pronunciation-inline",
  alsoMeans: "practice-session-also-means",
  wordRowActions: "practice-session-word-row-actions",
  reviewMenuWrap: "practice-session-review-menu-wrap",
  reviewMenu: "practice-session-review-menu",
  savedLine: "practice-session-saved-line",
  choice: "practice-session-choice",
  choiceText: "practice-session-choice-text",
  blank: "practice-session-blank",
  contextBox: "practice-session-context",
  definition: "practice-session-definition",
  hintHidden: "practice-session-hint-hidden",
  nextLine: "practice-session-next-line",
  taskHead: "practice-session-task-head",
  bandLine: "practice-session-band-line",
  wordName: "practice-session-word-name",
  lbl: "practice-session-section-label",
} as const;

type Screen =
  | { name: "boot" }
  | { name: "preparing" }
  | { name: "loading-next" }
  | { name: "waiting" }
  | { name: "exercise" }
  | { name: "grammar" }
  | { name: "answer" }
  | { name: "familiarity" }
  | { name: "end" }
  | { name: "invite" }
  | { name: "error"; title: ReactNode; detail: ReactNode; retry: "prepare" | "next" | "answer" | "finish"; action?: FailureAction };

// The one useful step when retrying cannot help, such as a missing key.
type FailureAction = { label: string; href: string };

type RetryAction = "prepare" | "next" | "answer" | "finish";
type ActiveRun = { controller: AbortController; generation: number };

type InitialState = {
  screen: Screen;
  readiness: PracticeSessionReadiness;
  sessionId: string | null;
  exercise: PracticeSessionExercise | null;
  answer: PracticeSessionAnswerView | null;
  summary: PracticeSessionFinishResponse | null;
  completed: number;
  selected: number | null;
  hintBlocks?: Array<{ level: number; text: string; translation?: string | null }>;
  reactionsOpen?: boolean;
};

const REACTIONS: { key: PracticeReaction }[] = [
  { key: "already_know" },
  { key: "too_easy" },
  { key: "not_relevant" },
  { key: "too_hard" },
];

const TASK_CAPTIONS: Record<PracticeSessionExercise["taskType"], string> = {
  cloze: "Complete the sentence",
  meaning_recognition: "Meaning in context",
  definition_match: "Match the definition",
  collocation_fill: "Complete the sentence",
  meaning_to_word: "Recall the expression",
  context_recall: "Recall from context",
  example_completion: "Complete the sentence",
  define_in_own_words: "Explain in your own words",
  use_in_sentence: "Use it in a sentence",
};

const HINT_STEP_LABELS: ReadonlyArray<readonly [prefix: string, label: string]> = [
  ["Origin: ", "Origin"],
  ["Word structure: ", "Word structure"],
  ["Common phrases: ", "Common phrases"],
  ["Compare with: ", "Compare with"],
];

const FAMILIARITY_CHOICES: { rating: PracticeFamiliarityRating; label: string; hint: string }[] = [
  { rating: "unknown", label: "New to me", hint: "I don’t recognize it yet." },
  { rating: "seen_in_context", label: "Seen it before", hint: "I follow it, but I don’t use it." },
  { rating: "know_not_using", label: "Know it, rarely use it", hint: "Clear to me, rare in my speech." },
  { rating: "actively_using", label: "I use it", hint: "It comes out when I speak or write." },
];

type PendingPracticeAnswer = {
  sessionId: string;
  exerciseId: string;
  answer: string;
  usedHint: boolean;
  dontKnow: boolean;
};

function pendingPracticeAnswerKey(sessionId: string): string {
  return `gloss.practice.pending-answer:${sessionId}`;
}

function readPendingPracticeAnswer(sessionId: string, exerciseId: string): PendingPracticeAnswer | null {
  try {
    const key = pendingPracticeAnswerKey(sessionId);
    const stored = window.sessionStorage.getItem(key);
    if (!stored) return null;
    const value = JSON.parse(stored) as Partial<PendingPracticeAnswer>;
    if (value.sessionId !== sessionId || value.exerciseId !== exerciseId
        || typeof value.answer !== "string" || value.answer.length > 5_000
        || typeof value.usedHint !== "boolean" || typeof value.dontKnow !== "boolean") {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return value as PendingPracticeAnswer;
  } catch {
    return null;
  }
}

function writePendingPracticeAnswer(value: PendingPracticeAnswer): void {
  try {
    window.sessionStorage.setItem(pendingPracticeAnswerKey(value.sessionId), JSON.stringify(value));
  } catch {
    // The current screen still keeps the answer in React state if storage is unavailable.
  }
}

function clearPendingPracticeAnswer(sessionId: string): void {
  try {
    window.sessionStorage.removeItem(pendingPracticeAnswerKey(sessionId));
  } catch {
    // Storage can be unavailable in private browser contexts.
  }
}

function blankReadiness(): PracticeSessionReadiness {
  return { sessionId: fixtureSessionId, ready: 0, total: 8, status: "preparing", canStart: false };
}

function answerForFixture(correct: boolean, fixture: PracticeFixtureName): PracticeSessionAnswerView {
  const item = fixture === "model-feedback" || fixture === "quota-answer"
    ? practiceFixtureExercises[5]
    : fixture === "phrase-answer" ? practiceFixtureExercises[4] : practiceFixtureExercises[3];
  const answer: PracticeSessionAnswerView = {
    exerciseId: item.exerciseId,
    reason: item.reason,
    taskType: item.taskType,
    correct,
    aiVerdict: fixture === "model-feedback" ? "almost" : fixture === "quota-answer" ? "unavailable" : null,
    feedback: fixture === "quota-answer"
      ? `${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`
      : fixture === "model-feedback"
      ? "Your explanation captures the main idea. Add how the expression affects progress."
      : fixture === "wrong"
        ? "That does not match this task. Review the meaning and try another hint next time."
        : null,
    checklist: fixture === "model-feedback" ? [
      { check: "Explains that progress is slowed", passed: true },
      { check: "Names a point or stage in a process", passed: true },
      { check: "Uses a clear example", passed: false },
    ] : [],
    ...(fixture === "model-feedback" ? {
      yourAnswer: "something that slows the work",
      feedbackLines: [{ label: "Got it" as const, text: "Slowing progress." }, { label: "Fix" as const, text: "Say where in the process it happens." }],
    } : {}),
    word: item.word,
    isNew: fixture === "new-word",
    wordStatus: fixture === "hidden-word" ? "hidden" : "learning",
    frequency: item.frequency,
    ipa: item.ipa,
    meaning: item.meaning,
    translation: item.translation,
    example: item.example,
    comesBackText: fixture === "hidden-word" ? "hidden from practice" : fixture === "quota-answer" ? "No schedule change" : correct ? "in 2 days" : "tomorrow",
    allowedReactions: REACTIONS.map(({ key }) => key),
    reaction: null,
    availableFeedbackActions: fixture === "model-feedback" ? ["like_topic", "ai_verdict_disagreed"] : ["like_topic"],
  };
  return fixture === "sparse-answer"
    ? { ...answer, ipa: null, translation: null, example: "Call me ___ when you arrive." }
    : answer;
}

function initialState(fixture?: PracticeFixtureName): InitialState {
  const ready = { sessionId: fixtureSessionId, ready: 8, total: 8, status: "ready" as const, canStart: true };
  const setupFailures: Partial<Record<PracticeFixtureName, ApiFailure>> = {
    "setup-key-missing": { ok: false, code: "provider_key_missing", message: "Raw provider text." },
    "setup-model-unselected": { ok: false, code: "model_not_selected", message: "Raw provider text." },
    "setup-key-rejected": { ok: false, code: "provider_key_rejected", message: "Raw provider text." },
  };
  const setupFailure = fixture ? setupFailures[fixture] : undefined;
  if (setupFailure) {
    const copy = friendlyFailure(setupFailure, "prepare");
    return {
      screen: { name: "error", ...copy, retry: "prepare" },
      readiness: blankReadiness(),
      sessionId: null,
      exercise: null,
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }
  const exerciseIndex: Partial<Record<PracticeFixtureName, number>> = {
    recognise: 0,
    meaning: 1,
    gap: 2,
    recall: 3,
    "meaning-recognition": 0,
    "definition-match": 1,
    cloze: 2,
    "meaning-to-word": 3,
    "meaning-to-word-hint": 3,
    "context-recall": 3,
    "example-completion": 2,
    "collocation-fill": 4,
    "define-in-own-words": 5,
    "fallback-task": 5,
      "use-in-sentence": 6,
      "word-of-day": 6,
    "hint-1": 2,
    "hint-2": 2,
    "hint-3": 2,
    "no-hints": 2,
    "one-hint": 2,
    "two-hints": 2,
  };

  if (fixture === "preparing") {
    return {
      screen: { name: "preparing" },
      readiness: { sessionId: fixtureSessionId, ready: 2, total: 8, status: "preparing", canStart: false },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "resume-hints") {
    return {
      screen: { name: "boot" },
      readiness: ready,
      sessionId: null,
      exercise: null,
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "first-ready") {
    return {
      screen: { name: "exercise" },
      readiness: { sessionId: fixtureSessionId, ready: 1, total: 8, status: "preparing", canStart: true },
      sessionId: fixtureSessionId,
      exercise: practiceFixtureExercises[0],
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "grammar-rewrite" || fixture === "grammar-answer") {
    return {
      screen: { name: "grammar" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: null,
      completed: 2,
      selected: null,
    };
  }

  if (fixture === "voice-final" || fixture === "voice-recording" || fixture === "voice-text" || fixture === "voice-error") {
    const exercise = {
      ...practiceFixtureExercises[6],
      prompt: "Write a sentence using “bottleneck”.",
      instruction: "Write a sentence using “bottleneck”.",
    };
    return {
      screen: { name: "exercise" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise,
      answer: null,
      summary: null,
      completed: 7,
      selected: null,
    };
  }

  if (fixture && exerciseIndex[fixture] !== undefined) {
    const completed = exerciseIndex[fixture] ?? 0;
    const hintLevel = fixture === "hint-1" || fixture === "meaning-to-word-hint" ? 1
      : fixture === "hint-2" ? 2
        : fixture === "hint-3" ? 3 : 0;
    const hintStepCount = fixture === "no-hints" ? 0 : fixture === "one-hint" ? 1 : fixture === "two-hints" ? 2 : 3;
    const sourceExercise = fixture === "context-recall" || fixture === "example-completion"
      ? { ...rungFourVariantFixture(fixture), hintLevel, hintStepCount }
      : { ...practiceFixtureExercises[completed], hintLevel, hintStepCount };
    const exercise = sourceExercise.taskType === "meaning_to_word"
      ? { ...sourceExercise, sentence: "" }
      : sourceExercise;
    return {
      screen: { name: "exercise" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise: fixture === "fallback-task"
        ? { ...exercise, isFallback: true }
        : fixture === "word-of-day"
          ? { ...exercise, isWordOfDay: true, situation: "One person signs every order, so the whole team is waiting.", prompt: "Write one sentence about this with \u201Cbottleneck\u201D." }
          : exercise,
      answer: null,
      summary: null,
      completed,
      selected: null,
      hintBlocks: practiceFixtureHintSteps.slice(0, hintLevel).map((text, index) => ({
        level: index + 1,
        text,
        ...(fixture === "meaning-to-word-hint" && index === 0 ? { translation: exercise.translation } : {}),
      })),
    };
  }

  if (fixture === "correct" || fixture === "wrong" || fixture === "review" || fixture === "new-word" || fixture === "hidden-word" || fixture === "quota-answer"
      || fixture === "phrase-answer" || fixture === "sparse-answer" || fixture === "reactions-open" || fixture === "familiarity" || fixture === "model-feedback") {
    const familiarity = fixture === "familiarity";
    const exercise = { ...practiceFixtureExercises[fixture === "model-feedback" || fixture === "quota-answer" ? 5 : fixture === "phrase-answer" ? 4 : 3], familiarityQuestion: familiarity };
    return {
      screen: { name: familiarity ? "familiarity" : "answer" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise,
      answer: answerForFixture(fixture !== "wrong" && fixture !== "review" && fixture !== "model-feedback" && fixture !== "quota-answer", fixture),
      summary: null,
      completed: 3,
      selected: null,
      reactionsOpen: fixture === "reactions-open",
    };
  }

  if (fixture === "loading") {
    return {
      screen: { name: "loading-next" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: null,
      completed: 3,
      selected: null,
    };
  }

  if (fixture === "end" || fixture === "end-long" || fixture === "end-wait" || fixture === "round-wait") {
    const waiting = fixture === "end-wait";
    const long = fixture === "end-long";
    return {
      screen: { name: "end" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId,
        summary: waiting ? "2 words in 1 minute." : long ? "12 words in 9 minutes." : "8 words in 6 minutes.",
        correct: waiting ? 2 : long ? 9 : 6,
        answered: waiting ? 2 : long ? 12 : 8,
        total: waiting ? 2 : long ? 12 : 8,
        durationSeconds: waiting ? 60 : 360,
        durationMinutes: waiting ? 1 : 6,
        words: long ? practiceFixtureLongSummaryWords : practiceFixtureSummaryWords.slice(0, waiting ? 2 : 8),
        ...(waiting ? {} : { showToolsInvitation: true }),
        ...(waiting ? { nextRoundAvailable: false as const, nextRoundText: "tomorrow" } : {}),
      },
      completed: waiting ? 2 : long ? 12 : 8,
      selected: null,
    };
  }

  if (fixture === "end-empty") {
    return {
      screen: { name: "end" },
      readiness: { sessionId: fixtureSessionId, ready: 0, total: 0, status: "finished", canStart: false },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId, summary: "0 words in 0 minutes.", correct: 0, answered: 0, total: 0,
        durationSeconds: 0, durationMinutes: 0, words: [], nextRoundAvailable: false, nextRoundText: "tomorrow",
      },
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "end-unchecked") {
    return {
      screen: { name: "end" },
      readiness: { sessionId: fixtureSessionId, ready: 2, total: 2, status: "ready", canStart: true },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId,
        summary: "0 words in 1 minute.",
        correct: 0,
        answered: 0,
        unchecked: 2,
        total: 2,
        durationSeconds: 60,
        durationMinutes: 1,
        nextRoundAvailable: false,
        words: [],
      },
      completed: 2,
      selected: null,
    };
  }

  if (fixture === "end-partly-unchecked") {
    return {
      screen: { name: "end" },
      readiness: { sessionId: fixtureSessionId, ready: 2, total: 2, status: "ready", canStart: true },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId,
        summary: "0 words in 1 minute.",
        correct: 1,
        answered: 1,
        unchecked: 1,
        total: 2,
        durationSeconds: 60,
        durationMinutes: 1,
        nextRoundAvailable: true,
        words: practiceFixtureSummaryWords.slice(0, 1),
      },
      completed: 2,
      selected: null,
    };
  }

  if (fixture === "end-mixed") {
    return {
      screen: { name: "end" },
      readiness: { sessionId: fixtureSessionId, ready: 3, total: 3, status: "ready", canStart: true },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId,
        summary: "2 words in 3 minutes.",
        correct: 1,
        answered: 2,
        skipped: 1,
        total: 3,
        durationSeconds: 180,
        durationMinutes: 3,
        words: practiceFixtureMixedWords,
        nextRoundAvailable: true,
        nextRoundSize: 3,
        nextRoundNote: "New words come 3 a day.",
      },
      completed: 3,
      selected: null,
    };
  }

  if (fixture === "end-errors" || fixture === "end-clean") {
    const words = fixture === "end-errors"
      ? practiceFixtureErrorSummaryWords
      : practiceFixtureErrorSummaryWords.map((word) => ({ ...word, outcome: "correct" as const, note: undefined, comesBackText: "in 3 days" }));
    const correct = words.filter((word) => word.outcome === "correct").length;
    return {
      screen: { name: "end" },
      readiness: { sessionId: fixtureSessionId, ready: 6, total: 6, status: "finished", canStart: false },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: {
        sessionId: fixtureSessionId,
        summary: "6 words in 4 minutes.",
        correct,
        answered: words.length,
        total: words.length,
        durationSeconds: 240,
        durationMinutes: 4,
        nextRoundAvailable: true,
        words,
        advice: fixture === "end-errors"
          ? { kind: "easier_task", expressionId: practiceFixtureAdviceId, word: "in the meantime" }
          : { kind: "less_often", expressionId: practiceFixtureAdviceId, word: "take in" },
      },
      completed: 6,
      selected: null,
    };
  }

  if (fixture === "define-context") {
    const sentence = "The smoke alarm went off at three in the morning.";
    const start = sentence.indexOf("went off");
    return {
      screen: { name: "exercise" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise: {
        ...practiceFixtureExercises[5],
        sentence,
        markedExpression: { start, end: start + "went off".length },
        prompt: "What does \u201Cwent off\u201D mean in this sentence?",
        instruction: "Explain \u201Cgo off\u201D in your own words.",
      },
      answer: null,
      summary: null,
      completed: 1,
      selected: null,
    };
  }

  if (fixture === "wrong-choice") {
    const exercise = practiceFixtureExercises[0];
    return {
      screen: { name: "answer" },
      readiness: ready,
      sessionId: fixtureSessionId,
      exercise,
      answer: {
        ...answerForFixture(false, "wrong"),
        taskType: exercise.taskType,
        yourAnswer: exercise.options?.[1],
        correctAnswer: exercise.options?.[0],
        feedback: null,
      },
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "short-round") {
    return {
      screen: { name: "exercise" },
      readiness: { sessionId: fixtureSessionId, ready: 3, total: 3, status: "ready", canStart: true, note: "The rest are not due yet." },
      sessionId: fixtureSessionId,
      exercise: practiceFixtureExercises[2],
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "waiting") {
    return {
      screen: { name: "waiting" },
      readiness: { sessionId: fixtureSessionId, ready: 3, total: 8, status: "preparing", canStart: true },
      sessionId: fixtureSessionId,
      exercise: null,
      answer: null,
      summary: null,
      completed: 3,
      selected: null,
    };
  }

  if (fixture === "error") {
    return {
      screen: { name: "error", title: "Practice isn't ready.", detail: "Try again in a moment.", retry: "prepare" },
      readiness: blankReadiness(),
      sessionId: null,
      exercise: null,
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  if (fixture === "quota-error") {
    const copy = friendlyFailure({ ok: false, code: "quota_exceeded", message: TODAY_FREE_CHECKS_USED_UP }, "prepare");
    return {
      screen: { name: "error", ...copy, retry: "prepare" },
      readiness: blankReadiness(),
      sessionId: null,
      exercise: null,
      answer: null,
      summary: null,
      completed: 0,
      selected: null,
    };
  }

  return {
    screen: { name: "boot" },
    readiness: blankReadiness(),
    sessionId: null,
    exercise: null,
    answer: null,
    summary: null,
    completed: 0,
    selected: null,
  };
}

// Practice names the missing step in the learner's words and offers the one
// action that fixes it; the engine's own sentence (which names Settings tabs)
// stays for the Mac app and the extension.
function setupCopy(code: string, keySource?: KeySource): { title: string; notice: string; action?: string } | null {
  if (code === "provider_key_missing" || code === "provider_key_rejected") return practiceKeyCopy(code, keySource);
  if (code !== "model_not_selected") return null;
  return keySource === "server"
    ? { title: "Choose a practice model in the gloss app.", notice: "Choose a model in the gloss app.", action: "Providers help" }
    : { title: NO_SERVER_MODEL, notice: NO_SERVER_MODEL };
}

/** The waiting screen must keep asking for the next exercise even when every planned item is ready. */
export function shouldKeepPollingReadiness(
  latest: { status: string; ready: number; total: number },
  stage: string,
): boolean {
  if (latest.status === "failed" || latest.status === "empty" || latest.status === "finished") return false;
  return latest.status === "preparing" || latest.ready < latest.total || stage === "waiting";
}

export function friendlyFailure(failure: ApiFailure, action: RetryAction, options?: { keySource?: KeySource }): { title: ReactNode; detail: ReactNode; action?: FailureAction } {
  const setup = setupCopy(failure.code, options?.keySource);
  if (setup && options?.keySource === "server") {
    // Keys and models are managed in the Mac app, never in this browser.
    // Settings here is the recovery page (steps + Retry).
    return {
      title: setup.title,
      detail: <>Open <strong>{SERVER_KEY_PLACE}</strong> in the gloss app, then try again.</>,
      ...(setup.action ? { action: { label: setup.action, href: "/settings" } } : {}),
    };
  }
  if (setup) return { title: setup.title, detail: null, ...(setup.action ? { action: { label: setup.action, href: "/settings" } } : {}) };
  if (isQuota(failure)) {
    return {
      title: TODAY_FREE_CHECKS_USED_UP,
      detail: <KeyHint />,
    };
  }
  if (failure.code === "budget_exhausted") {
    return {
      title: DEMO_USED_UP,
      detail: <KeyHint />,
    };
  }
  if (isAiOff(failure)) return { title: "Practice is paused right now.", detail: "Please come back later." };
  if (failure.code === "network") return { title: <>{"We couldn't reach "}<BrandName />.</>, detail: "Check your connection, then try again." };
  if (failure.code === "not_found") return { title: "This practice has ended.", detail: "Start a new round." };
  if (action === "answer") return { title: "We couldn't check that answer.", detail: "Please try again." };
  if (action === "next") return { title: "The next exercise isn't ready.", detail: "Try again in a moment." };
  if (action === "finish") return { title: "We couldn't finish this session.", detail: "Try again in a moment." };
  return { title: "We couldn't prepare practice.", detail: "Try again in a moment." };
}

export function noticeForAnswerFailure(failure: ApiFailure, keySource?: KeySource): string {
  const setup = setupCopy(failure.code, keySource);
  if (setup) return `${setup.notice} Your answer wasn't checked.`;
  if (isQuota(failure)) return `${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`;
  if (isAiOff(failure)) return "Checking isn't available today. Your answer wasn't checked.";
  if (failure.code === "not_found") return "This practice has ended.";
  if (failure.message === HELD_BACK_MESSAGE) return `${HELD_BACK_MESSAGE} Your answer is still here.`;
  return "Your answer is still here; try again in a moment.";
}

function showWordOfDay(exercise: PracticeSessionExercise): boolean {
  return exercise.taskType === "use_in_sentence"
    && exercise.isWordOfDay === true
    && hasText(exercise.situation);
}

function renderMarkedExpression(sentence: string, range: PracticeSessionExercise["markedExpression"]): ReactNode {
  if (!range || range.start >= range.end || range.end > sentence.length) return sentence;
  return <>{sentence.slice(0, range.start)}<mark>{sentence.slice(range.start, range.end)}</mark>{sentence.slice(range.end)}</>;
}

function isApiFailure<T>(result: ApiResult<T>): result is ApiFailure {
  return !result.ok;
}

function hasText(value: string | null | undefined): value is string {
  return Boolean(value?.trim());
}

// A translation that only repeats the meaning says nothing twice: normalize
// whitespace, case and punctuation before comparing.
export function isDuplicateTranslation(translation: string | null | undefined, meaning: string): boolean {
  const normalize = (value: string): string =>
    value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/gu, " ");
  return hasText(translation) && normalize(translation) === normalize(meaning);
}

const BLANK_EXAMPLE = /_{2,}/;

// The rewrite task is offered after this many requests for the next exercise
// (the first opens the round, so two exercises are done by the third).
const GRAMMAR_AFTER_CALLS = 3;

function fixtureGrammarTask(fixture: PracticeFixtureName | undefined): GrammarRewriteTask | null {
  if (fixture !== "grammar-rewrite" && fixture !== "grammar-answer") return null;
  const sentence = "Unless you will call me, I will leave.";
  return { id: "fixture-grammar", sentence, wrongStart: 11, wrongEnd: 20, title: "will call \u2192 call" };
}

function fixtureGrammarResult(fixture: PracticeFixtureName | undefined): GrammarRewriteAnswerResponse | null {
  if (fixture !== "grammar-answer") return null;
  return {
    correct: true,
    fixed: "Unless you call me, I will leave.",
    fixedStart: 11,
    fixedEnd: 15,
    ruleLine: "After unless, use the present: not will.",
  };
}

// Screenshots and the fixture page show the voice field in its states without a microphone.
function voiceFixtureState(fixture: PracticeFixtureName | undefined): VoiceFieldState {
  if (fixture === "voice-recording") return { kind: "recording", elapsedMs: 7000 };
  if (fixture === "voice-error") return { kind: "error", reason: "nothing_recorded" };
  return { kind: "idle" };
}

export { exampleSegments };

export function isShowableExample(example: string | null | undefined): example is string {
  return hasText(example) && !BLANK_EXAMPLE.test(example);
}

export function hintButtonLabel(hintLevel: number, hintStepCount: number): string | null {
  return hintStepCount > 0 && hintLevel <= 0 ? "Hint" : null;
}

// The server decides which steps exist, so each label comes from the step's own
// prefix rather than from its position in the list.
export function splitHintStep(text: string): { label: string; body: string } {
  const trimmed = text.trim();
  for (const [prefix, label] of HINT_STEP_LABELS) {
    if (trimmed.startsWith(prefix)) return { label, body: trimmed.slice(prefix.length) };
  }
  return { label: "Hint", body: trimmed };
}

const VERDICT_PATHS = {
  correct: "M5 12.5l4.5 4.5L19 7.5",
  almost: "M6 12h12",
  wrong: "M6 6l12 12M18 6L6 18",
  unknown: "M12 11v6M12 7.2v.1",
  unchecked: "M12 11v6M12 7.2v.1",
} as const;

function VerdictGlyph({ verdict }: { verdict: keyof typeof VERDICT_PATHS }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={VERDICT_PATHS[verdict]} /></svg>;
}

export function PracticeHintList({ blocks }: { blocks: Array<{ level: number; text: string; translation?: string | null }> }) {
  if (!blocks.length) return null;
  return (
    <ol className={styles.hintList} aria-label="Hints shown">
      {blocks.map(({ level, text, translation }) => {
        const { label, body } = splitHintStep(text);
        return (
          <li className={styles.hintItem} key={level}>
            <span className={styles.hintLabel}>{label}</span>
            <span>{body}</span>
            {translation?.trim() ? <><span className={styles.hintLabel}>Translation</span><span>{translation}</span></> : null}
          </li>
        );
      })}
    </ol>
  );
}

export function PracticeHintButton({
  hintLevel,
  hintStepCount,
  pending = false,
  disabled = false,
  onRequest,
}: {
  hintLevel: number;
  hintStepCount: number;
  pending?: boolean;
  disabled?: boolean;
  onRequest?: () => void;
}) {
  const label = hintButtonLabel(hintLevel, hintStepCount);
  if (!label) return null;
  return (
    <button
      className={styles.secondaryButton}
      type="button"
      onClick={onRequest}
      disabled={disabled || pending}
      title="A small clue is recorded with this answer."
    >
      {pending ? "Getting hint…" : label}
    </button>
  );
}

export function PracticeAnswerPronunciation({ word, ipa }: { word: string; ipa: string | null }) {
  if (!hasText(word)) return null;
  return (
    <span className={styles.pronunciationInline}>
      <VocabularyPronunciation text={word} ipa={ipa} allowPhrase iconOnly />
    </span>
  );
}

export function PracticeAnswerDetails({ answer }: { answer: PracticeSessionAnswerView }) {
  // Phrases get their audio too, with or without a stored transcription.
  const showTranslation = hasText(answer.translation) && !isDuplicateTranslation(answer.translation, answer.meaning);
  const showExample = isShowableExample(answer.example);
  return (
    <>
      <div>
        <p className={styles.sectionLabel}>Meaning</p>
        <p className={styles.meaning}>{answer.meaning}</p>
        {showTranslation ? <p className={styles.translation}>Translation: {answer.translation}</p> : null}
      </div>
      {showExample ? (
        <div>
          <p className={styles.sectionLabel}>Example</p>
          <p className={styles.example}>{exampleSegments(answer.example.trim(), answer.word).map((part, i) => part.target ? <strong key={i}>{part.text}</strong> : <span key={i}>{part.text}</span>)}</p>
        </div>
      ) : null}
      {answer.otherSenses?.length ? (
        <div>
          <p className={styles.sectionLabel}>Also means</p>
          {answer.otherSenses.map((sense) => <p className={styles.alsoMeans} key={sense}>{sense}</p>)}
        </div>
      ) : null}
    </>
  );
}

export interface PracticeSessionProps {
  client?: PracticeSessionClient;
  initialFixture?: PracticeFixtureName;
  // The saved word chosen from My words (?expression=ID). It is offered to
  // the server once, at the start of the first round in this mount.
  expressionId?: string;
  // "Practice these words": a round of exactly these.
  expressionIds?: string[];
}

const EXPRESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REQUESTED_WORDS = 8;

// The words the page address asks for, as part of the prepare request. The
// address is not trusted: broken ids are dropped, the server drops the ones
// that are not the learner's to practise.
export function requestedPracticeWords(
  expressionId?: string,
  expressionIds?: readonly string[],
): { expressionIds: string[] } | { expressionId: string } | undefined {
  const listed = [...new Set(expressionIds ?? [])].filter((id) => EXPRESSION_UUID.test(id)).slice(0, MAX_REQUESTED_WORDS);
  if (listed.length > 0) return { expressionIds: listed };
  return expressionId && EXPRESSION_UUID.test(expressionId) ? { expressionId } : undefined;
}

export function PracticeSession(props: PracticeSessionProps) {
  if (props.initialFixture || props.client) return <PracticeSessionBody {...props} />;
  return <PracticeSessionAccess expressionId={props.expressionId} expressionIds={props.expressionIds} />;
}

type PracticeProgress = { total: number; done: number; current: number | null };

type PracticeFocusDestination = "answer" | "next" | "familiarity" | "grammar-result";
type PracticeFocusTransition = {
  destination: PracticeFocusDestination;
  source: HTMLElement;
  /** False when nothing in the round held focus, as on arrival or after a tap. */
  fromControl: boolean;
  moved: boolean;
};

// The 72px header and the card under it are the same on every screen of a
// round, so the card never moves between question, review and results.
function PracticeFrame({ progress = null, children }: { progress?: PracticeProgress | null; children: ReactNode }) {
  return (
    <div className={styles.viewport}>
      <header className={styles.topRow}>
        {progress ? (
          <div className={styles.progressHeader} role="progressbar" aria-label={`${progress.done} of ${progress.total} exercises`} aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
            {Array.from({ length: progress.total }, (_, index) => (
              <span key={index} className={index < progress.done ? styles.segmentDone : index === progress.current ? styles.segmentCurrent : styles.segment} />
            ))}
          </div>
        ) : <span className={styles.progressHeader} />}
        <nav className={styles.sessionNavigation} aria-label="Practice session actions">
          <Link className={styles.exitLink} href="/editor" aria-label="Exit practice"><span aria-hidden="true">✕</span> Exit</Link>
        </nav>
      </header>
      <div className="practice-session-shell">
        <section className={styles.window} aria-label="Practice session">{children}</section>
      </div>
    </div>
  );
}

function PracticeWait({ label }: { label: string }) {
  return (
    <div className={styles.loadingContent} role="status" aria-live="polite">
      <p className={styles.loadingLine}>{label}</p>
    </div>
  );
}

export function PracticeSessionLoading({ label }: { label: string }) {
  return (
    <PracticeFrame>
      <PracticeWait label={label} />
    </PracticeFrame>
  );
}

// One option of a choice task or of the quick question: a number in a square.
function ChoiceButton({ index, selected, disabled, tabIndex, onPick, buttonRef, onKeyDown, children }: {
  index: number;
  selected: boolean;
  disabled: boolean;
  tabIndex?: number;
  onPick: () => void;
  buttonRef?: (node: HTMLButtonElement | null) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  children: ReactNode;
}) {
  return (
    <button ref={buttonRef} className={styles.choice} type="button" role="radio" aria-checked={selected} tabIndex={tabIndex} disabled={disabled} onClick={onPick} onKeyDown={onKeyDown}>
      <span className={styles.optionNumber} aria-hidden="true">{index + 1}</span>
      <span className={styles.choiceText}>{children}</span>
    </button>
  );
}

// A gap in a sentence is drawn as a line; the text stays for screen readers.
function renderSentence(sentence: string, range: PracticeSessionExercise["markedExpression"]): ReactNode {
  if (range) return renderMarkedExpression(sentence, range);
  return sentence.split(/(_{2,})/).map((part, index) => /^_{2,}$/.test(part)
    ? <span className={styles.blank} key={index}>{part}</span>
    : part);
}

// Errors come first: they are what the learner should look at.
const VERDICT_ORDER = { missed: 0, almost: 1 } as const;

function PracticeSessionAccess({ expressionId, expressionIds }: Pick<PracticeSessionProps, "expressionId" | "expressionIds">) {
  const access = useAccess();
  const { result, reload } = useLoad(getMe);

  if (!result) return <PracticeSessionLoading label="Checking your access." />;

  if (isApiFailure(result)) {
    if (isUnauthorized(result)) return <GuestSessionRecovery />;
    return (
      <PracticeFrame>
        <div className={styles.errorScreen}>
          <h1 className={styles.endTitle}>We couldn&apos;t check access.</h1>
          <p className={styles.endLine}>Try again in a moment.</p>
          <footer className={styles.errorActions}>
            <Link className={styles.quietLink} href="/editor">Back to writing</Link>
            <Button className={styles.primaryButton} onClick={reload}>Try again</Button>
          </footer>
        </div>
      </PracticeFrame>
    );
  }

  const identity = `${result.data.learner.id}:${result.data.accessMode}:${access.sessionRevision}`;
  return (
    <div className="relative h-full">
      {!result.data.aiEnabled && result.data.accessMode === "hosted" ? (
        <div className="absolute left-4 right-24 top-2 z-[80]">{serverHasNoKey(result.data)
          ? <PracticeNeedsKeyNotice className="mx-auto max-w-xl" />
          : <DemoSpentNotice className="mx-auto max-w-xl" />}</div>
      ) : null}
      <PracticeSessionBody key={identity} client={livePracticeSessionClient} expressionId={expressionId} expressionIds={expressionIds} />
    </div>
  );
}

function PracticeSessionBody({ client, initialFixture, expressionId, expressionIds }: PracticeSessionProps) {
  const access = useAccess();
  const start = useMemo(() => initialState(initialFixture), [initialFixture]);
  const sessionClient = useMemo(
    () => client ?? (initialFixture ? createFixturePracticeClient(initialFixture) : livePracticeSessionClient),
    [client, initialFixture],
  );
  const fixedFixture = Boolean(initialFixture && initialFixture !== "flow" && initialFixture !== "resume-hints");
  const [screen, setScreenState] = useState<Screen>(start.screen);
  const [readiness, setReadinessState] = useState(start.readiness);
  const [sessionId, setSessionId] = useState<string | null>(start.sessionId);
  const [exercise, setExercise] = useState<PracticeSessionExercise | null>(start.exercise);
  const [answer, setAnswer] = useState<PracticeSessionAnswerView | null>(start.answer);
  const [answerWasDontKnow, setAnswerWasDontKnow] = useState(false);
  const continueButtonRef = useRef<HTMLButtonElement | null>(null);
  const focusTransitionRef = useRef<PracticeFocusTransition | null>(null);
  const [summary, setSummary] = useState<PracticeSessionFinishResponse | null>(start.summary);
  const [completed, setCompleted] = useState(start.completed);
  const [selected, setSelected] = useState<number | null>(start.selected);
  const [familiarityChoice, setFamiliarityChoice] = useState<number | null>(null);
  const [familiarityFocusIndex, setFamiliarityFocusIndex] = useState(0);
  const [typedAnswer, setTypedAnswer] = useState(initialFixture === "voice-recording" || initialFixture === "voice-text" ? "I was reluctant to go there alone" : "");
  const [hintBlocks, setHintBlocks] = useState(start.hintBlocks ?? []);
  const [hintLevel, setHintLevel] = useState(start.exercise?.hintLevel ?? start.hintBlocks?.length ?? 0);
  const [usedHint, setUsedHint] = useState((start.exercise?.hintLevel ?? 0) > 0);
  const [hintPending, setHintPending] = useState(false);
  const [reactionsOpen, setReactionsOpen] = useState(start.reactionsOpen ?? false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const reviewMenuButtonRef = useRef<HTMLButtonElement>(null);
  const reviewMenuRef = useRef<HTMLDivElement>(null);
  const [savedFeedback, setSavedFeedback] = useState<PracticeFeedbackAction[]>([]);
  const [familiaritySaved, setFamiliaritySaved] = useState(false);
  const [notice, setNotice] = useState<ReactNode | null>(null);
  const [sessionLost, setSessionLost] = useState(false);
  const [grammarTask, setGrammarTask] = useState<GrammarRewriteTask | null>(fixtureGrammarTask(initialFixture));
  const [grammarResult, setGrammarResult] = useState<GrammarRewriteAnswerResponse | null>(fixtureGrammarResult(initialFixture));
  // The session's one rewrite task is asked for once, after the second exercise.
  const grammarAskedRef = useRef(false);
  const nextCallsRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  const stageRef = useRef<Screen>(start.screen);
  const readinessRef = useRef<PracticeSessionReadiness>(start.readiness);
  const activeRunRef = useRef<ActiveRun | null>(null);
  const generationRef = useRef(0);
  const firstStartRef = useRef(false);
  // A malformed ?expression= value is ignored entirely; a well-formed one
  // is applied once per mount, so a reload cannot add the word twice or
  // start a second round (the server also deduplicates within a round).
  const requestedWords = initialFixture ? undefined : requestedPracticeWords(expressionId, expressionIds);
  const expressionAppliedRef = useRef(false);
  const easierWordRef = useRef<string | undefined>(undefined);
  const choiceRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const endPrimaryRef = useRef<HTMLButtonElement & HTMLAnchorElement>(null);
  const recallId = useId();

  const setScreen = (next: Screen) => {
    stageRef.current = next;
    setScreenState(next);
  };
  const requestFocusTransition = (destination: PracticeFocusDestination): PracticeFocusTransition | null => {
    // A second event during the same request must not replace the focus owner
    // that the admitted action recorded.
    if (busyRef.current) return null;
    const source = document.activeElement ?? document.body;
    const fromControl = Boolean(source.closest('[aria-label="Practice session"]'));
    if (!(source instanceof HTMLElement) || (source !== document.body && !fromControl)) {
      focusTransitionRef.current = null;
      return null;
    }
    const transition = { destination, source, fromControl, moved: false };
    focusTransitionRef.current = transition;
    return transition;
  };
  const clearFocusTransition = (transition: PracticeFocusTransition | null) => {
    if (transition && focusTransitionRef.current === transition) focusTransitionRef.current = null;
  };
  const markSessionLost = () => {
    setSessionLost(true);
    if (!["exercise", "answer", "familiarity"].includes(stageRef.current.name)) {
      setScreen({ name: "invite" });
    }
  };
  const setReadiness = (next: PracticeSessionReadiness) => {
    readinessRef.current = next;
    setReadinessState(next);
  };

  const withLock = async (action: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const isCurrentRun = (run: ActiveRun | null) =>
    mountedRef.current && (!run || (
      activeRunRef.current === run
      && run.generation === generationRef.current
      && !run.controller.signal.aborted
    ));

  const setFailure = (failure: ApiFailure, action: RetryAction) => {
    if (isUnauthorized(failure)) {
      markSessionLost();
      return;
    }
    const copy = friendlyFailure(failure, action, { keySource: access.session?.keySource });
    setScreen({ name: "error", ...copy, retry: action });
  };

  const finishSession = async (id: string, run = activeRunRef.current) => {
    setScreen({ name: "loading-next" });
    const result = await sessionClient.finish(id, run ? { signal: run.controller.signal } : undefined);
    if (!isCurrentRun(run)) return;
    if (isApiFailure(result)) {
      setFailure(result, "finish");
      return;
    }
    clearPracticeSessionHints(id);
    setSummary(result.data);
    setScreen({ name: "end" });
  };

  const loadNext = async (id: string, run = activeRunRef.current) => {
    setNotice(null);
    setScreen({ name: "loading-next" });
    nextCallsRef.current += 1;
    if (nextCallsRef.current >= GRAMMAR_AFTER_CALLS && (await offerGrammar(id, run))) return;
    const result = await sessionClient.next(id, run ? { signal: run.controller.signal } : undefined);
    if (!isCurrentRun(run)) return;
    if (isApiFailure(result)) {
      setFailure(result, "next");
      return;
    }
    // Discard legacy browser hint text; the server reprojects revealed steps
    // from the learner's current translation language on every resume.
    clearPracticeSessionHints(id);
    if (result.data.pendingFamiliarity) {
      if (!initialFixture) clearPendingPracticeAnswer(id);
      setExercise(result.data.pendingFamiliarity.exercise);
      setAnswer(result.data.pendingFamiliarity.answer);
      // Its answer is already counted; the word counts again once it is rated.
      setCompleted((value) => Math.max(0, value - 1));
      setScreen({ name: "familiarity" });
      return;
    }
    if (result.data.status === "ready" && result.data.exercise) {
      const nextExercise = result.data.exercise;
      setExercise(nextExercise);
      setAnswer(null);
      setAnswerWasDontKnow(false);
      setSelected(null);
      setTypedAnswer("");
      setHintBlocks((nextExercise.hintBlocks ?? []).filter(({ level }) => level <= nextExercise.hintLevel));
      setHintLevel(nextExercise.hintLevel);
      setUsedHint(result.data.hintUsed ?? result.data.exercise.hintLevel > 0);
      if (!initialFixture) {
        const draft = readPendingPracticeAnswer(id, nextExercise.exerciseId);
        if (draft) {
          if (nextExercise.answerMode === "choice") {
            const choiceIndex = nextExercise.options?.indexOf(draft.answer) ?? -1;
            if (choiceIndex >= 0) setSelected(choiceIndex);
          } else {
            setTypedAnswer(draft.answer);
          }
          setUsedHint(draft.usedHint || (result.data.hintUsed ?? nextExercise.hintLevel > 0));
          setNotice("Your answer is still here; try again in a moment.");
        } else {
          clearPendingPracticeAnswer(id);
        }
      }
      setReactionsOpen(false);
      setSavedFeedback([]); setReviewMenuOpen(false); setReactionsOpen(false);
      setScreen({ name: "exercise" });
    } else if (result.data.status === "waiting") {
      setExercise(null);
      // The server is still working on this round, so the round stays open.
      setScreen({ name: "waiting" });
    } else {
      setExercise(null);
      // A short round may end before the second exercise: ask once more here.
      if (await offerGrammar(id, run)) return;
      await finishSession(id);
    }
  };

  // The rewrite task, if a grammar point is due. Returns true when it is shown.
  const offerGrammar = async (id: string, run: ActiveRun | null): Promise<boolean> => {
    if (initialFixture || grammarAskedRef.current) return false;
    grammarAskedRef.current = true;
    const found = await getGrammarRewrite(id);
    if (!isCurrentRun(run)) return true;
    if (!found.ok || !found.data.task) return false;
    setGrammarTask(found.data.task);
    setGrammarResult(null);
    setScreen({ name: "grammar" });
    return true;
  };

  const checkGrammar = async (text: string) => {
    if (!grammarTask) return;
    const focusTransition = requestFocusTransition("grammar-result");
    let checked = false;
    await withLock(async () => {
      setNotice(null);
      const result = await answerGrammarRewrite(grammarTask.id, text);
      if (!result.ok) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't check that. Try again in a moment.");
        return;
      }
      checked = true;
      setGrammarResult(result.data);
    });
    if (!checked) clearFocusTransition(focusTransition);
  };

  const leaveGrammar = async (skip: boolean) => {
    if (!sessionId || !grammarTask) return;
    const focusTransition = requestFocusTransition("next");
    const task = grammarTask;
    await withLock(async () => {
      // A skip is stored as a skip and never counts against the point.
      if (skip && !initialFixture) await skipGrammarRewrite(task.id);
      setGrammarTask(null);
      setGrammarResult(null);
      setNotice(null);
      await loadNext(sessionId);
    });
    if (stageRef.current.name === "error") clearFocusTransition(focusTransition);
  };

  // `easierWordId`: a round of that one word with an easy task. A retry after a
  // failed start asks for the same round again.
  const startSession = async (startAnotherRound = false, easierWordId?: string) => {
    easierWordRef.current = easierWordId;
    requestFocusTransition("next");
    setNotice(null);
    await withLock(async () => {
      activeRunRef.current?.controller.abort();
      const run: ActiveRun = {
        controller: new AbortController(),
        generation: ++generationRef.current,
      };
      activeRunRef.current = run;
      setScreen({ name: "boot" });
      setSessionId(null);
      setExercise(null);
      setAnswer(null);
      setAnswerWasDontKnow(false);
      setSummary(null);
      setCompleted(0);
      setSelected(null);
      setTypedAnswer("");
      setHintBlocks([]);
      setHintLevel(0);
      setUsedHint(false);
      setHintPending(false);
      setReactionsOpen(false);
      setSavedFeedback([]); setReviewMenuOpen(false); setReactionsOpen(false);
      const wantedWords = !startAnotherRound && !expressionAppliedRef.current ? requestedWords : undefined;
      const active = startAnotherRound
        ? null
        : await sessionClient.active({ signal: run.controller.signal });
      if (!isCurrentRun(run)) return;
      if (active && isApiFailure(active)) {
        setFailure(active, "prepare");
        return;
      }
      if (active && !isApiFailure(active) && active.data.session) {
        let resumed = active.data.session;
        if (wantedWords) {
          // Offer the chosen word to the open round first; the server adds
          // it when there is room and otherwise just continues the round. For a
          // list of words it answers with a round of its own.
          const joined = await sessionClient.prepare(
            { requestId: newRequestId(), size: 8, ...wantedWords },
            { signal: run.controller.signal },
          );
          if (!isCurrentRun(run)) return;
          if (isApiFailure(joined)) {
            setFailure(joined, "prepare");
            return;
          }
          expressionAppliedRef.current = true;
          resumed = joined.data;
        }
        setReadiness(resumed);
        setSessionId(resumed.sessionId);
        setCompleted(Math.min(resumed.answered ?? 0, Math.max(0, resumed.total - 1)));
        if (resumed.status === "failed") {
          setScreen({ name: "error", title: "Practice couldn't be prepared.", detail: "Try again in a moment.", retry: "prepare" });
          return;
        }
        if (resumed.total === 0 || resumed.status === "empty") {
          await finishSession(resumed.sessionId, run);
        } else {
          await loadNext(resumed.sessionId, run);
        }
        return;
      }
      const result = await sessionClient.prepare(
        { requestId: newRequestId(), size: 8, ...(easierWordId ? { expressionId: easierWordId, easier: true }
          : wantedWords ?? {}) },
        { signal: run.controller.signal },
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        setFailure(result, "prepare");
        return;
      }
      if (wantedWords) expressionAppliedRef.current = true;
      const prepared = result.data;
      setReadiness(prepared);
      setSessionId(prepared.sessionId);
      if (prepared.status === "failed") {
        setScreen({ name: "error", title: "Practice couldn't be prepared.", detail: "Try again in a moment.", retry: "prepare" });
        return;
      }
      if (prepared.total === 0 || prepared.status === "empty") {
        await finishSession(prepared.sessionId, run);
      } else if (prepared.canStart) {
        await loadNext(prepared.sessionId, run);
      } else if (startAnotherRound) {
        await loadNext(prepared.sessionId, run);
      } else {
        setScreen({ name: "preparing" });
      }
    });
  };

  const changeRest = async (change: "lessOften" | "undoLessOften"): Promise<boolean> => {
    if (!summary?.advice) return false;
    const result = await sessionClient[change](summary.advice.expressionId);
    if (isApiFailure(result) && isUnauthorized(result)) markSessionLost();
    return result.ok;
  };

  const submitAnswer = async (dontKnow = false) => {
    if (!sessionId || !exercise) return;
    const focusTransition = requestFocusTransition("answer");
    const run = activeRunRef.current;
    const value = dontKnow ? "" : exercise.answerMode !== "choice"
      ? typedAnswer.trim()
      : exercise.options?.[selected ?? -1] ?? "";
    if (!dontKnow && !value) return;

    await withLock(async () => {
      setNotice(null);
      if (!initialFixture) {
        writePendingPracticeAnswer({
          sessionId,
          exerciseId: exercise.exerciseId,
          answer: value,
          usedHint,
          dontKnow,
        });
      }
      const result = await sessionClient.answer(sessionId, {
        exerciseId: exercise.exerciseId,
        answer: value,
        usedHint,
        ...(dontKnow ? { dontKnow: true } : {}),
      }, run ? { signal: run.controller.signal } : undefined);
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (result.message === HELD_BACK_MESSAGE) clearPendingPracticeAnswer(sessionId);
        if (isUnauthorized(result)) markSessionLost();
        else setNotice(noticeForAnswerFailure(result, access.session?.keySource));
        return;
      }
      if (!initialFixture) clearPendingPracticeAnswer(sessionId);
      setHintBlocks([]);
      setAnswerWasDontKnow(dontKnow);
      setAnswer(result.data.answer);
      setScreen({ name: "answer" });
    });
    if (stageRef.current.name !== "answer") clearFocusTransition(focusTransition);
  };

  // Moving on without answering: the server stores a skip (never a miss), and
  // the next task opens at once because there is no answer card to read.
  const skipExercise = async () => {
    if (!sessionId || !exercise) return;
    const focusTransition = requestFocusTransition("next");
    const run = activeRunRef.current;
    let advanced = false;
    await withLock(async () => {
      setNotice(null);
      const result = await sessionClient.answer(sessionId, {
        exerciseId: exercise.exerciseId,
        answer: "",
        usedHint: false,
        skipped: true,
      }, run ? { signal: run.controller.signal } : undefined);
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) { markSessionLost(); return; }
        // The task may already be closed on the server (a stored answer);
        // moving on is still right. Any other failure keeps the task open.
        if (result.code !== "conflict") {
          setNotice("We couldn't skip that. Try again in a moment.");
          return;
        }
      }
      if (!initialFixture) clearPendingPracticeAnswer(sessionId);
      setCompleted((value) => Math.min(value + 1, readinessRef.current.total));
      advanced = true;
      await loadNext(sessionId, run);
    });
    if (!advanced) clearFocusTransition(focusTransition);
  };

  const transcribeVoice: Transcribe = async (wav, attemptId, signal) => {
    const result = await transcribe(attemptId, wav, signal);
    if (result.ok) return { ok: true, text: result.data.text };
    if (isUnauthorized(result)) markSessionLost();
    const setupReason = setupVoiceReason(result.code);
    if (setupReason) return { ok: false, reason: setupReason };
    return { ok: false, reason: isQuota(result) ? "limit_reached" : isAiOff(result) ? "service_off" : "failed" };
  };

  const requestHint = async () => {
    if (!sessionId || !exercise || hintButtonLabel(hintLevel, exercise.hintStepCount) === null || hintPending) return;
    await withLock(async () => {
      setHintPending(true);
      setNotice(null);
      const run = activeRunRef.current;
      const result = await sessionClient.hint(
        sessionId,
        { exerciseId: exercise.exerciseId },
        run ? { signal: run.controller.signal } : undefined,
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't get a hint. Your answer is still yours to choose.");
        setHintPending(false);
        return;
      }
      setHintBlocks((blocks) => {
        if (blocks.some(({ level }) => level === result.data.level)) return blocks;
        return [...blocks, { level: result.data.level, text: result.data.hint, translation: result.data.translation }]
          .sort((left, right) => left.level - right.level);
      });
      setHintLevel(result.data.level);
      setUsedHint(true);
      setHintPending(false);
    });
  };

  const saveReaction = async (reaction: PracticeReaction) => {
    if (!sessionId || !answer || busy || answer.reaction) return;
    await withLock(async () => {
      setNotice(null);
      const run = activeRunRef.current;
      const result = await sessionClient.reaction(
        sessionId,
        { exerciseId: answer.exerciseId, reaction },
        run ? { signal: run.controller.signal } : undefined,
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't save that response. You can keep going.");
        return;
      }
      setAnswer(result.data.answer);
    });
  };

  const saveFeedback = async (action: PracticeFeedbackAction) => {
    if (!sessionId || !answer || busy || savedFeedback.includes(action)) return;
    await withLock(async () => {
      setNotice(null);
      const run = activeRunRef.current;
      const result = await sessionClient.feedback(
        sessionId,
        { exerciseId: answer.exerciseId, action },
        run ? { signal: run.controller.signal } : undefined,
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't save that response. You can keep going.");
        return;
      }
      setSavedFeedback((actions) => [...actions, action]);
    });
  };

  const submitFamiliarity = async (rating: PracticeFamiliarityRating) => {
    if (!sessionId || !exercise || busy || familiaritySaved) return;
    const chosen = FAMILIARITY_CHOICES.findIndex((choice) => choice.rating === rating);
    if (chosen >= 0) {
      setFamiliarityChoice(chosen);
      setFamiliarityFocusIndex(chosen);
    }
    const focusTransition = requestFocusTransition("next");
    let advanced = false;
    await withLock(async () => {
      setNotice(null);
      const run = activeRunRef.current;
      const result = await sessionClient.familiarity(
        sessionId,
        { exerciseId: exercise.exerciseId, rating },
        run ? { signal: run.controller.signal } : undefined,
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't save that answer. You can try again.");
        return;
      }
      // "Saved" is shown only now, after the API confirmed the rating.
      setFamiliaritySaved(true);
      setExercise((current) => current ? { ...current, familiarity: rating, familiarityQuestion: false } : current);
      setCompleted((value) => Math.min(value + 1, readinessRef.current.total));
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (!isCurrentRun(run)) return;
      setFamiliaritySaved(false);
      advanced = true;
      await loadNext(sessionId, run);
    });
    if (!advanced) clearFocusTransition(focusTransition);
  };

  // "Try again" sends the answer again while its text or choice is still there;
  // otherwise it goes back to the question.
  const canTryAnswerAgain = Boolean(exercise)
    && (exercise?.answerMode !== "choice" ? typedAnswer.trim().length > 0 : selected !== null)
    && !busy && !sessionLost;
  const retry = () => {
    if (screen.name !== "error") return;
    if (screen.retry === "prepare") void startSession(Boolean(easierWordRef.current), easierWordRef.current);
    else if (screen.retry === "finish" && sessionId) {
      requestFocusTransition("next");
      void withLock(() => finishSession(sessionId));
    } else if (screen.retry === "next" && sessionId) {
      requestFocusTransition("next");
      void withLock(() => loadNext(sessionId));
    } else if (screen.retry === "answer") void submitAnswer();
  };

  const continueAnswer = async () => {
    if (!sessionId) return;
    if (exercise?.familiarityQuestion && !exercise.familiarity) {
      requestFocusTransition("familiarity");
      setFamiliarityChoice(null);
      setFamiliarityFocusIndex(0);
      setScreen({ name: "familiarity" });
      return;
    }
    const focusTransition = requestFocusTransition("next");
    await withLock(async () => {
      setCompleted((value) => Math.min(value + 1, readinessRef.current.total));
      await loadNext(sessionId);
    });
    if (stageRef.current.name === "error") clearFocusTransition(focusTransition);
  };

  useEffect(() => {
    mountedRef.current = true;
    // On arrival a text answer takes the caret, unless something else holds focus.
    requestFocusTransition("next");
    if (!fixedFixture && screen.name === "boot" && !firstStartRef.current) {
      firstStartRef.current = true;
      void startSession();
    }
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) activeRunRef.current?.controller.abort();
      });
    };
    // A session starts once per mounted page. Retries always use a fresh id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Entering the waiting screen restarts the bounded poller, which may have stopped at ready >= total.
  const isWaitingScreen = screen.name === "waiting";
  useEffect(() => {
    if (fixedFixture || !sessionId) return;
    const controller = new AbortController();
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = activeRunRef.current;
    const shouldKeepPolling = () => shouldKeepPollingReadiness(readinessRef.current, stageRef.current.name);

    const poll = async () => {
      if (!mountedRef.current || controller.signal.aborted || !shouldKeepPolling()) return;
      if (attempts >= 60) {
        const name = stageRef.current.name;
        // Behind an open task nothing is wrong: the next request asks again.
        if (name === "preparing" || name === "waiting") {
          setScreen({ name: "error", title: "Practice is taking too long.", detail: "Your answers are saved. Try again in a moment.", retry: "prepare" });
        }
        return;
      }
      attempts += 1;
      const result = await sessionClient.readiness(sessionId, { signal: controller.signal });
      if (!isCurrentRun(run) || controller.signal.aborted) return;
      if (isApiFailure(result)) {
        if (isUnauthorized(result)) {
          markSessionLost();
          return;
        }
        const waiting = stageRef.current.name === "preparing" || stageRef.current.name === "waiting";
        if (waiting && setupCopy(result.code)) {
          setFailure(result, "prepare");
          return;
        }
        setNotice("We couldn't refresh preparation. We'll keep checking.");
      } else {
        setReadiness(result.data);
        if (result.data.status === "empty" && stageRef.current.name === "preparing") {
          await finishSession(sessionId);
          return;
        }
        if (result.data.status === "failed") {
          if (stageRef.current.name === "preparing" || stageRef.current.name === "waiting") {
            setScreen({ name: "error", title: "We couldn't prepare this round.", detail: "Start a fresh round in a moment.", retry: "prepare" });
            return;
          }
          setNotice("Some exercises couldn't be prepared. Your current answer is safe.");
        }
        if (result.data.canStart && stageRef.current.name === "preparing") {
          await withLock(() => loadNext(sessionId));
        } else if (stageRef.current.name === "waiting") {
          await withLock(() => loadNext(sessionId));
        }
      }
      if (shouldKeepPolling()) timer = setTimeout(poll, 1_300);
    };

    timer = setTimeout(poll, 900);
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  // Keep one bounded poller for this session; callbacks use its stable client and session id.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fixedFixture, sessionId, sessionClient, isWaitingScreen]);

  useEffect(() => {
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (sessionLost) return;
      if (event.defaultPrevented) return;
      // IME composition: Enter confirms the composed text, it must not submit.
      if (event.isComposing || event.keyCode === 229) return;
      // Enter held down after an answer must not run on through the review.
      if (event.repeat) {
        if (event.key === "Enter") event.preventDefault();
        return;
      }
      const target = event.target;
      const element = target instanceof HTMLElement ? target : null;
      const inPractice = Boolean(element?.closest('[aria-label="Practice session"]'));
      if (!inPractice && target !== document.body) return;
      const typing = element?.isContentEditable
        || element instanceof HTMLInputElement
        || element instanceof HTMLTextAreaElement;
      const onChoice = Boolean(element?.closest('[role="radio"]'));
      const onButton = !onChoice && Boolean(element?.closest("button, a, summary"));

      // The review menu and the word reason handle their own Escape (close and
      // keep focus on their trigger); this document handler must not then move
      // focus to Exit.
      // Checked via the DOM because this listener's closure can be stale.
      if (event.key === "Escape" && (element?.closest('[role="menu"][aria-label="More actions"]') || element?.closest('button[aria-haspopup="menu"][aria-expanded="true"], button[aria-controls$="-word-reason"]'))) return;
      if (event.key === "Escape" && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)) return;
      if (event.key === "Escape" && (screen.name === "exercise" || screen.name === "answer" || screen.name === "familiarity")) {
        event.preventDefault();
        document.querySelector<HTMLAnchorElement>(".practice-session-exit-link")?.focus();
        return;
      }
      if (event.key === "Enter" && event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey) {
        if (screen.name === "exercise" && exercise?.answerMode === "output") {
          event.preventDefault();
          void submitAnswer();
        }
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || (event.shiftKey && event.key !== "?")) return;

      if (screen.name === "exercise" && exercise) {
        if (exercise.answerMode === "choice" && /^[1-4]$/.test(event.key) && !typing) {
          const index = Number(event.key) - 1;
          if (exercise.options?.[index]) {
            event.preventDefault();
            setSelected(index);
            choiceRefs.current[index]?.focus();
          }
          return;
        }
        if ((event.key === "?" || event.key.toLowerCase() === "h") && !typing) {
          event.preventDefault();
          void requestHint();
          return;
        }
        if (event.key === "Enter") {
          if (onButton) return;
          if (typing) {
            // Single-line input submits via the form; a multiline field checks
            // on Enter and keeps Shift+Enter for a new line.
            if (!(element instanceof HTMLTextAreaElement) || event.shiftKey) return;
          }
          event.preventDefault();
          void submitAnswer();
        }
      } else if (screen.name === "answer" && !typing && ["Enter", " ", "ArrowRight"].includes(event.key)) {
        if (onButton && event.key !== "ArrowRight") return;
        event.preventDefault();
        void continueAnswer();
      } else if (screen.name === "familiarity" && !typing && /^[1-4]$/.test(event.key)) {
        const choice = FAMILIARITY_CHOICES[Number(event.key) - 1];
        if (choice) {
          event.preventDefault();
          void submitFamiliarity(choice.rating);
        }
      }
    };

    document.addEventListener("keydown", onDocumentKeyDown);
    return () => document.removeEventListener("keydown", onDocumentKeyDown);
  // State dependencies rebind shortcuts to the current answer without changing native control activation.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screen, exercise, typedAnswer, selected, usedHint, sessionId, busy, sessionLost, sessionClient, hintLevel, hintPending]);

  useEffect(() => {
    const noteMovedFocus = (event: Event) => {
      const transition = focusTransitionRef.current;
      if (!transition) return;
      if (event.type === "keydown") {
        if ((event as KeyboardEvent).key === "Tab") transition.moved = true;
        return;
      }
      const target = event.target;
      if (event.type === "focusin" && target === document.body) return;
      if (target instanceof Node && (target === transition.source || transition.source.contains(target))) return;
      transition.moved = true;
    };
    document.addEventListener("focusin", noteMovedFocus, true);
    document.addEventListener("pointerdown", noteMovedFocus, true);
    document.addEventListener("keydown", noteMovedFocus, true);
    return () => {
      document.removeEventListener("focusin", noteMovedFocus, true);
      document.removeEventListener("pointerdown", noteMovedFocus, true);
      document.removeEventListener("keydown", noteMovedFocus, true);
    };
  }, []);

  useEffect(() => {
    const transition = focusTransitionRef.current;
    if (!transition) return;

    let target: HTMLElement | null = null;
    if (!busy && transition.destination === "answer" && screen.name === "answer") {
      target = continueButtonRef.current;
    } else if (!busy && transition.destination === "familiarity" && screen.name === "familiarity") {
      target = choiceRefs.current[familiarityFocusIndex] ?? choiceRefs.current[0];
    } else if (!busy && transition.destination === "grammar-result" && screen.name === "grammar" && grammarResult) {
      target = document.querySelector<HTMLElement>('[aria-label="Practice session"] .practice-session-footer-answer .practice-session-primary-button');
    } else if (!busy && transition.destination === "next") {
      if (screen.name === "exercise" && exercise) {
        if (exercise.answerMode !== "choice") target = document.getElementById(recallId);
        else if (transition.fromControl) target = choiceRefs.current[0];
        else focusTransitionRef.current = null;
      } else if (screen.name === "grammar") {
        target = document.querySelector<HTMLElement>('[aria-label="Practice session"] textarea');
      } else if (screen.name === "end") {
        target = endPrimaryRef.current
          ?? document.querySelector<HTMLElement>('[aria-label="Practice session"] .practice-session-end-actions a');
      }
    }

    if (target) {
      focusTransitionRef.current = null;
      const focusStayedWithAction = !transition.moved
        && (document.activeElement === transition.source || document.activeElement === document.body);
      if (focusStayedWithAction && target.isConnected) target.focus({ preventScroll: true });
    } else if (screen.name === "error" || screen.name === "invite") {
      focusTransitionRef.current = null;
    }
  }, [screen.name, exercise, grammarResult, familiarityFocusIndex, busy, recallId]);

  const pickChoice = (index: number) => {
    setSelected(index);
    choiceRefs.current[index]?.focus();
  };

  // Arrows move within the options, as in a native radio group.
  const moveChoice = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    const count = exercise?.options?.length ?? 0;
    if (!step || !count) return;
    event.preventDefault();
    pickChoice((index + step + count) % count);
  };

  const moveFamiliarityChoice = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    const next = (index + step + FAMILIARITY_CHOICES.length) % FAMILIARITY_CHOICES.length;
    event.preventDefault();
    setFamiliarityChoice(next);
    setFamiliarityFocusIndex(next);
    choiceRefs.current[next]?.focus();
  };

  const checkForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitAnswer();
  };

  if (screen.name === "invite") {
    return <div className={styles.invite}><GuestSessionRecovery /></div>;
  }

  const total = Math.max(1, readiness.total || 8);
  const activeIndex = Math.min(completed, total - 1);
  const shownProgress = screen.name === "end" ? total
    : screen.name === "answer" || screen.name === "familiarity" ? Math.min(completed + 1, total) : completed;
  // Nothing is known about the round before its session exists.
  const progress: PracticeProgress | null = sessionId && readiness.total > 0
    ? { total, done: shownProgress, current: screen.name === "end" ? null : activeIndex }
    : null;
  const answerRevealed = Boolean(answer?.dontKnow || answerWasDontKnow);
  const verdict: "unknown" | "unchecked" | "correct" | "almost" | "wrong" = answerRevealed ? "unknown"
    : answer?.aiVerdict === "unavailable" ? "unchecked"
      : answer?.aiVerdict === "pass" || (answer?.aiVerdict === null && answer.correct) ? "correct"
        : answer?.aiVerdict === "almost" ? "almost" : "wrong";
  const heading = exercise?.instruction.match(/“([^”]+)”/)?.[1] ?? exercise?.prompt;
  const endWords = [...(summary?.words ?? [])].sort((left, right) =>
    (VERDICT_ORDER[left.outcome as keyof typeof VERDICT_ORDER] ?? 2) - (VERDICT_ORDER[right.outcome as keyof typeof VERDICT_ORDER] ?? 2));
  const nothingChecked = Boolean(summary && summary.answered === 0 && (summary.unchecked ?? 0) > 0);
  const emptyRound = summary?.total === 0;
  const canRepeat = Boolean(summary) && summary?.nextRoundAvailable !== false && !emptyRound;

  return (
    <PracticeFrame progress={progress}>
      {sessionLost ? <GuestSessionRecovery /> : null}
      {screen.name === "boot" || screen.name === "preparing" || screen.name === "loading-next" || screen.name === "waiting" ? (
        <PracticeWait label={screen.name === "waiting" || screen.name === "loading-next" ? "Getting your next word…" : "Preparing your practice."} />
      ) : null}
      {(screen.name === "preparing" || screen.name === "waiting") && notice ? <p className={styles.notice} role="status">{notice}</p> : null}

      {screen.name === "exercise" && exercise ? (
        <form className={styles.sessionForm} onSubmit={checkForm}>
          <div className={styles.sessionBody}>
            {exercise.answerMode === "output" ? (
              <>
                <div className={styles.taskHead}>
                  <p className={styles.eyebrow}>{TASK_CAPTIONS[exercise.taskType]}</p>
                  {showWordOfDay(exercise) ? <p className={styles.wordOfDay}>Word of the day</p> : null}
                  <h1 className={styles.exerciseWord}>{heading}</h1>
                  {/* A sentence task names the meaning to use. */}
                  {exercise.taskType === "use_in_sentence" && exercise.sentence ? <p className={styles.situation}>{exercise.sentence}</p> : null}
                </div>
                {exercise.taskType !== "use_in_sentence" && exercise.sentence ? <p className={styles.contextBox}>{renderMarkedExpression(exercise.sentence, exercise.markedExpression)}</p> : null}
                {showWordOfDay(exercise) ? <p className={styles.situation}>{exercise.situation?.trim()}</p> : null}
                <label className={styles.fieldLabel} htmlFor={recallId}>{exercise.prompt}</label>
              </>
            ) : (
              <>
                <div className={styles.taskHead}>
                  <p className={styles.eyebrow}>{TASK_CAPTIONS[exercise.taskType]}</p>
                  <p className={styles.instruction}>{exercise.instruction}</p>
                </div>
                {exercise.sentence ? (
                  <p className={exercise.taskType === "definition_match" ? styles.definition : styles.hero}>{renderSentence(exercise.sentence, exercise.markedExpression)}</p>
                ) : null}
                {exercise.answerMode === "typed" ? (
                  <div className={styles.meaningCue}>
                    <p className={styles.sectionLabel}>Meaning</p>
                    <p className={styles.promptText}>{exercise.prompt}</p>
                  </div>
                ) : null}
              </>
            )}
            {exercise.answerMode === "typed" ? (
              <div className={styles.recallField}>
                <label htmlFor={recallId}>Your answer</label>
                <input
                  id={recallId}
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={typedAnswer}
                  onChange={(event) => setTypedAnswer(event.target.value)}
                  disabled={busy || sessionLost}
                  placeholder="Type the expression"
                />
              </div>
            ) : exercise.answerMode === "output" ? (
              <div className={styles.recallField}>
                <VoiceAnswerField
                  id={recallId}
                  value={typedAnswer}
                  onChange={setTypedAnswer}
                  attemptId={exercise.exerciseId}
                  transcribe={transcribeVoice}
                  disabled={busy || sessionLost}
                  placeholder="Type your answer in English"
                  initialState={voiceFixtureState(initialFixture)}
                />
              </div>
            ) : (
              <div className={styles.familiarityOptions} data-layout="grid" role="radiogroup" aria-label="Choose one answer">
                {exercise.options?.map((option, index) => (
                  <ChoiceButton
                    key={`${index}-${option}`}
                    index={index}
                    selected={selected === index}
                    tabIndex={index === (selected ?? 0) ? 0 : -1}
                    disabled={busy || sessionLost}
                    buttonRef={(node) => { choiceRefs.current[index] = node; }}
                    onPick={() => setSelected(index)}
                    onKeyDown={(event) => moveChoice(event, index)}
                  >
                    {option}
                  </ChoiceButton>
                ))}
              </div>
            )}

            <PracticeHintList blocks={hintBlocks} />
            {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
          </div>
          <footer className={styles.footer}>
            <div className={styles.secondaryActions}>
              <PracticeHintButton
                hintLevel={hintLevel}
                hintStepCount={exercise.hintStepCount}
                pending={hintPending}
                disabled={busy || sessionLost}
                onRequest={() => void requestHint()}
              />
              <button className={styles.secondaryButton} type="button" onClick={() => void submitAnswer(true)} disabled={busy || sessionLost}>
                I don&apos;t know
              </button>
              {exercise.answerMode === "output" ? (
                <button className={styles.secondaryButton} type="button" onClick={() => void skipExercise()} disabled={busy || sessionLost}>
                  Skip
                </button>
              ) : null}
            </div>
            <button
              className={styles.primaryButton}
              type="submit"
              disabled={busy || sessionLost || (exercise.answerMode !== "choice" ? !typedAnswer.trim() : selected === null)}
            >
              {busy ? "Checking…" : <>Check<span className={styles.keyCap} aria-hidden="true">↵</span></>}
            </button>
          </footer>
          <p className={styles.srOnly}>Enter checks your answer. Shift+Enter adds a new line in a multiline field.</p>
        </form>
      ) : null}

      {screen.name === "grammar" && grammarTask ? (
        <GrammarRewrite
          key={grammarTask.id}
          task={grammarTask}
          result={grammarResult}
          busy={busy}
          notice={typeof notice === "string" ? notice : null}
          onCheck={(text) => void checkGrammar(text)}
          onSkip={() => void leaveGrammar(true)}
          onContinue={() => void leaveGrammar(false)}
        />
      ) : null}

      {screen.name === "answer" && answer ? (
        <div className={styles.answerScreen}>
          <div className={`${styles.verdictBand} ${verdict === "correct" ? styles.verdictCorrect : verdict === "almost" ? styles.verdictAlmost : verdict === "wrong" ? styles.verdictWrong : styles.verdictUnknown}`}>
            <p className={styles.resultLabel} role="status">
              <span className={styles.verdictIcon} aria-hidden="true"><VerdictGlyph verdict={verdict} /></span>
              {verdict === "unknown" ? "Here’s the answer" : verdict === "unchecked" ? "Not checked" : verdict === "correct" ? "Correct" : verdict === "almost" ? "Almost" : "Not quite"}
            </p>
            {answerRevealed ? (
              <p className={styles.feedbackSummary}>No problem. Read the meaning and the example.</p>
            ) : answer.feedback ? (
              <p className={styles.feedbackSummary}>{answer.feedback}</p>
            ) : null}
            {!answerRevealed && answer.yourAnswer ? (
              // An own-words answer reads as a quote; a picked or typed word lines up with the right one.
              answer.taskType === "define_in_own_words" || answer.taskType === "use_in_sentence"
                ? <p className={styles.returns}><strong>Your answer:</strong> “{answer.yourAnswer}”</p>
                : <p className={`${styles.returns} ${styles.bandLine}`}><strong>Your answer</strong><span>{answer.yourAnswer}</span></p>
            ) : null}
            {answer.correctAnswer ? <p className={styles.bandLine}><strong data-answer="">Answer</strong><span>{answer.correctAnswer}</span></p> : null}
            {!answerRevealed && answer.spellingCorrection ? <p className={styles.bandLine}><strong>Spelling</strong><span>{answer.spellingCorrection}</span></p> : null}
            {!answerRevealed && answer.feedbackLines?.length ? (
              <ul className={styles.checklist} aria-label="Feedback lines">
                {answer.feedbackLines.map((line) => (
                  <li className={styles.checklistItem} key={line.label}>
                    <span className={line.label === "Got it" ? styles.tagGotIt : line.label === "Fix" ? styles.tagFix : styles.tagPolish}>{line.label}</span><span>{line.text}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className={styles.answerBody}>
            <div className={styles.wordRow}>
              <span className={styles.wordName}>
                <h1 className={styles.word}>{answer.word}</h1>
                <WordReason reason={answer.reason} />
              </span>
              <PracticeAnswerPronunciation word={answer.word} ipa={answer.ipa} />
              <div className={styles.wordRowActions}>
                {answer.allowedReactions.includes("already_know") ? (
                  <button
                    className={styles.quietButton}
                    type="button"
                    aria-pressed={answer.reaction === "already_know"}
                    disabled={busy || sessionLost || Boolean(answer.reaction)}
                    onClick={() => void saveReaction("already_know")}
                  >
                    {answer.reaction === "already_know" ? "Marked as known" : "I already knew it"}
                  </button>
                ) : null}
                <div className={styles.reviewMenuWrap} onKeyDownCapture={(event) => {
                  // Escape while the menu is open (focus may still be on the
                  // trigger right after opening): close here and stop the
                  // event before the document handler moves focus to Exit.
                  if (event.key === "Escape" && reviewMenuOpen) {
                    event.preventDefault();
                    event.stopPropagation();
                    setReviewMenuOpen(false);
                    reviewMenuButtonRef.current?.focus();
                  }
                }}>
                  <button ref={reviewMenuButtonRef} className={styles.quietButton} type="button" aria-haspopup="menu" aria-expanded={reviewMenuOpen} aria-label="More actions" onClick={() => setReviewMenuOpen((open) => !open)} onKeyDown={(event) => {
                    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setReviewMenuOpen(false); reviewMenuButtonRef.current?.focus(); }
                    if (event.key === "ArrowDown" && reviewMenuRef.current) { event.preventDefault(); reviewMenuRef.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")[0]?.focus(); }
                  }}>•••</button>
                  {reviewMenuOpen ? (
                    <div ref={reviewMenuRef} className={styles.reviewMenu} role="menu" aria-label="More actions" onKeyDown={(event) => {
                      const items = [...(reviewMenuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
                      const index = items.indexOf(document.activeElement as HTMLButtonElement);
                      if (event.key === "Escape") { setReviewMenuOpen(false); reviewMenuButtonRef.current?.focus(); }
                      else if (event.key === "ArrowDown") { event.preventDefault(); items[(index + 1) % items.length]?.focus(); }
                      else if (event.key === "ArrowUp") { event.preventDefault(); items[(index - 1 + items.length) % items.length]?.focus(); }
                    }}>
                      {answer.availableFeedbackActions.includes("ai_verdict_disagreed") ? (
                        <button type="button" role="menuitem" onClick={() => { void saveFeedback("ai_verdict_disagreed"); setReviewMenuOpen(false); }} disabled={busy || sessionLost || savedFeedback.includes("ai_verdict_disagreed")}>
                          {savedFeedback.includes("ai_verdict_disagreed") ? "Disagreement recorded" : "I disagree with this check"}
                        </button>
                      ) : null}
                      {answer.availableFeedbackActions.includes("like_topic") ? (
                        <button type="button" role="menuitem" onClick={() => { void saveFeedback("like_topic"); setReviewMenuOpen(false); }} disabled={busy || sessionLost || savedFeedback.includes("like_topic")}>
                          {savedFeedback.includes("like_topic") ? "Topic liked" : "More like this topic"}
                        </button>
                      ) : null}
                      {answer.allowedReactions.some((reaction) => reaction !== "already_know") ? (
                        <button type="button" role="menuitem" aria-expanded={reactionsOpen} onClick={() => setReactionsOpen((open) => !open)} disabled={sessionLost || Boolean(answer.reaction)}>
                          Other reactions…
                        </button>
                      ) : null}
                      {reactionsOpen ? REACTIONS.filter(({ key }) => key !== "already_know" && answer.allowedReactions.includes(key)).map(({ key }) => (
                        <button key={key} type="button" role="menuitem" aria-pressed={answer.reaction === key} disabled={busy || sessionLost || Boolean(answer.reaction)} onClick={() => { void saveReaction(key); setReviewMenuOpen(false); }}>
                          {fixtureReactionLabels[key]}
                        </button>
                      )) : null}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            {answer.aiVerdict === "unavailable" ? (
              <StatusLine
                problem={{ kind: "not_checked" }}
                onAction={() => {
                  if (canTryAnswerAgain) void submitAnswer();
                  else if (exercise) setScreen({ name: "exercise" });
                }}
              />
            ) : null}
            <PracticeAnswerDetails answer={answer} />
            {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
          </div>
          <footer className={styles.footerAnswer}>
            {answer.comesBackText === "hidden from practice" ? <span className={styles.nextLine}>Hidden from practice.</span> : null}
            <button ref={continueButtonRef} className={styles.primaryButton} type="button" onClick={() => void continueAnswer()} disabled={busy || sessionLost}>
              {busy ? "Continuing…" : <>Continue<span className={styles.keyCap} aria-hidden="true">↵</span></>}
            </button>
          </footer>
        </div>
      ) : null}

      {screen.name === "familiarity" && exercise && answer ? (
        <div className={styles.familiarityScreen}>
          <div className={styles.answerBody}>
            <div className={styles.taskHead}>
              <p className={styles.eyebrow}>Quick question</p>
              <h1 className={styles.familiarityWord}>{answer.word}</h1>
            </div>
            <p className={styles.instruction}>How well did you know it before today?</p>
            <div className={styles.familiarityOptions} role="radiogroup" aria-label="How well did you know it">
              {FAMILIARITY_CHOICES.map(({ rating, label, hint }, index) => (
                  <ChoiceButton
                    key={rating}
                    index={index}
                    selected={exercise.familiarity === rating || familiarityChoice === index}
                    tabIndex={index === familiarityFocusIndex ? 0 : -1}
                    disabled={busy || sessionLost || familiaritySaved}
                    buttonRef={(node) => { choiceRefs.current[index] = node; }}
                    onPick={() => void submitFamiliarity(rating)}
                    onKeyDown={(event) => moveFamiliarityChoice(event, index)}
                  >
                  <b>{label}</b>
                  <span className={styles.familiarityHint}>{hint}</span>
                </ChoiceButton>
              ))}
            </div>
            {familiaritySaved ? <p className={styles.savedLine} role="status">Saved</p> : null}
            {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
          </div>
        </div>
      ) : null}

      {screen.name === "end" && summary && nothingChecked ? (
        // The model could not check anything: the round did not happen, so it
        // is never called complete. One status line says what happened.
        <div className={styles.endScreen} aria-label="Practice not checked">
          <StatusLine
            problem={{ kind: "not_checked" }}
            onAction={() => void startSession(true)}
          />
          <p className={styles.endLine}>Your answers were not counted.</p>
          <footer className={styles.endActions}>
            <Link className={styles.quietLink} href="/editor">Done</Link>
          </footer>
        </div>
      ) : null}

      {screen.name === "end" && summary && !nothingChecked ? (
        <div className={styles.endScreen} aria-label={(summary.unchecked ?? 0) > 0 ? "Practice partly checked" : "Practice complete"}>
          {(summary.unchecked ?? 0) > 0 ? (
            <StatusLine problem={{ kind: "not_checked" }} onAction={() => void startSession(true)} />
          ) : null}
          <h1 className={styles.endTitle}>
            {emptyRound ? "That is all for now"
              : summary.answered === 0 && (summary.skipped ?? 0) > 0 ? "You skipped this round"
                : `${summary.correct} of ${summary.answered} correct`}
          </h1>
          {emptyRound ? <p className={styles.endLine}>You can still practice any word from your list.</p> : null}
          <PracticeSummary words={endWords} />
          {summary.advice ? (
            <RoundAdvice
              key={summary.sessionId}
              advice={summary.advice}
              disabled={busy || sessionLost}
              onEasier={() => void startSession(true, summary.advice?.expressionId)}
              onLessOften={() => changeRest("lessOften")}
              onUndo={() => changeRest("undoLessOften")}
            />
          ) : null}
          <footer className={styles.endActions}>
            {canRepeat ? (
              <>
                <Link className={styles.quietLink} href="/editor">Done</Link>
                <button ref={endPrimaryRef} className={styles.primaryButton} type="button" onClick={() => void startSession(true)} disabled={busy || sessionLost}>
                  {busy ? "Preparing…" : <>Start another round<span className={styles.keyCap} aria-hidden="true">↵</span></>}
                </button>
              </>
            ) : emptyRound ? (
              <>
                <Link className={styles.quietLink} href="/editor">Done</Link>
                <Link ref={endPrimaryRef} className={`${styles.primaryButton} practice-session-primary-end`} href="/expressions">Open My words<span className={styles.keyCap} aria-hidden="true">↵</span></Link>
              </>
            ) : (
              <Link ref={endPrimaryRef} className={`${styles.primaryButton} practice-session-primary-end`} href="/editor">Done<span className={styles.keyCap} aria-hidden="true">↵</span></Link>
            )}
          </footer>
        </div>
      ) : null}

      {screen.name === "error" ? (
        <div className={styles.errorScreen}>
          <h1 className={styles.endTitle}>{screen.title}</h1>
          <p className={styles.endLine}>{screen.detail}</p>
          <footer className={styles.errorActions}>
            <Link className={styles.quietLink} href="/editor">Back to writing</Link>
            {screen.action ? (
              <Link className={styles.primaryButton} href={screen.action.href}>{screen.action.label}</Link>
            ) : (
              <button className={styles.primaryButton} type="button" onClick={retry} disabled={busy}>
                {busy ? "Trying…" : "Try again"}
              </button>
            )}
          </footer>
        </div>
      ) : null}
    </PracticeFrame>
  );
}
