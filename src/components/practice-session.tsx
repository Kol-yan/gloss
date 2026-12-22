"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { BrandName } from "@/components/brand";
import { DemoSpentNotice, GuestSessionRecovery } from "@/components/invite-required";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import { PracticeSummary } from "@/components/practice-summary";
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
import { PracticeSessionFinishResponse as PracticeSessionFinishResponseSchema } from "@/shared/contracts";
import { TODAY_FREE_CHECKS_USED_UP } from "@/shared/quota-messages";
import {
  createFixturePracticeClient,
  fixtureReactionLabels,
  fixtureSessionId,
  practiceFixtureHintSteps,
  practiceFixtureExercises,
  practiceFixtureLongSummaryWords,
  practiceFixtureMixedWords,
  practiceFixtureSummaryWords,
  rungFourVariantFixture,
  type PracticeFixtureName,
} from "@/lib/practice-session-fixtures";
import { clearPracticeSessionHints } from "@/lib/practice-hint-cache";
import { livePracticeSessionClient, type PracticeSessionClient } from "@/lib/practice-session-client";
import "./practice-session.css";

const styles = {
  accessScreen: "practice-session-access-screen",
  answerBody: "practice-session-answer-body",
  answerScreen: "practice-session-answer-screen",
  endActions: "practice-session-end-actions",
  endEyebrow: "practice-session-end-eyebrow",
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
  history: "practice-session-history",
  historyDot: "practice-session-history-dot",
  historyList: "practice-session-history-list",
  instruction: "practice-session-instruction",
  invite: "practice-session-invite",
  loadingContent: "practice-session-loading-content",
  loadingLine: "practice-session-loading-line",
  meaningCue: "practice-session-meaning-cue",
  meaning: "practice-session-meaning",
  notice: "practice-session-notice",
  option: "practice-session-option",
  optionGrid: "practice-session-option-grid",
  optionNumber: "practice-session-option-number",
  optionSelected: "practice-session-option-selected",
  path: "practice-session-path",
  pathBlock: "practice-session-path-block",
  pathDot: "practice-session-path-dot",
  progressHeader: "practice-session-progress-header",
  topRow: "practice-session-top-row",
  promptText: "practice-session-prompt-text",
  primaryButton: "practice-session-primary-button",
  progressFill: "practice-session-progress-fill",
  progressIndeterminate: "practice-session-progress-indeterminate",
  progressTrack: "practice-session-progress-track",
  pronunciation: "practice-session-pronunciation",
  quietButton: "practice-session-quiet-button",
  quietLink: "practice-session-quiet-link",
  roundNote: "practice-session-round-note",
  recallField: "practice-session-recall-field",
  resultLabel: "practice-session-result-label",
  returns: "practice-session-returns",
  sectionLabel: "practice-session-section-label",
  translation: "practice-session-translation",
  toolsInvitation: "practice-session-tools-invitation",
  toolsInvitationLink: "practice-session-tools-invitation-link",
  toolsInvitationTitle: "practice-session-tools-invitation-title",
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
  familiarityOption: "practice-session-familiarity-option",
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
  collocation_fill: "Complete the phrase",
  meaning_to_word: "Recall the expression",
  context_recall: "Recall from context",
  example_completion: "Complete the example",
  define_in_own_words: "Explain the expression",
  use_in_sentence: "Use the expression",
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

function completedPracticeSummaryKey(learnerId: string): string {
  return `gloss.practice.completed-summary:${learnerId}`;
}

function readCompletedPracticeSummary(learnerId: string): PracticeSessionFinishResponse | null {
  try {
    const key = completedPracticeSummaryKey(learnerId);
    const stored = window.sessionStorage.getItem(key);
    if (!stored) return null;
    const result = PracticeSessionFinishResponseSchema.safeParse(JSON.parse(stored));
    if (!result.success) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return result.data;
  } catch {
    return null;
  }
}

function writeCompletedPracticeSummary(learnerId: string, summary: PracticeSessionFinishResponse): void {
  try {
    window.sessionStorage.setItem(completedPracticeSummaryKey(learnerId), JSON.stringify(summary));
  } catch {
    // The current result screen still works if browser storage is unavailable.
  }
}

function clearCompletedPracticeSummary(learnerId: string | undefined): void {
  if (!learnerId) return;
  try {
    window.sessionStorage.removeItem(completedPracticeSummaryKey(learnerId));
  } catch {
    // Browser storage can be unavailable in private contexts.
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
          ? { ...exercise, isWordOfDay: true, situation: "At work, describe a delay in one sentence." }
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
const SETUP_COPY: Record<string, { title: string; notice: string; action: string }> = {
  provider_key_missing: { title: "Practice needs your AI key.", notice: "Add your AI key in Settings.", action: "Add key" },
  model_not_selected: { title: "Choose a model for practice.", notice: "Choose a model in Settings.", action: "Choose model" },
  provider_key_rejected: { title: "Your AI key isn't working.", notice: "Update your AI key in Settings.", action: "Update key" },
};

/** The waiting screen must keep asking for the next exercise even when every planned item is ready. */
export function shouldKeepPollingReadiness(
  latest: { status: string; ready: number; total: number },
  stage: string,
): boolean {
  if (latest.status === "failed" || latest.status === "empty" || latest.status === "finished") return false;
  return latest.status === "preparing" || latest.ready < latest.total || stage === "waiting";
}

export function friendlyFailure(failure: ApiFailure, action: RetryAction, options?: { localDesktop?: boolean }): { title: ReactNode; detail: ReactNode; action?: FailureAction } {
  const setup = SETUP_COPY[failure.code];
  if (setup && options?.localDesktop) {
    // Embedded (Mac app) mode: keys/models live in Mac → Providers, never in
    // this browser. Settings here is the recovery page (steps + Retry).
    return {
      title: failure.code === "model_not_selected" ? "Choose a practice model in the Gloss app." : "Practice needs a provider from the Gloss app.",
      detail: <>Open <strong>Mac → Providers</strong> in the Gloss app, add a key or choose a model, then retry — <Link href="/settings" className="font-semibold underline underline-offset-2">see recovery steps in Settings</Link>.</>,
      action: { label: "Providers help", href: "/settings" },
    };
  }
  if (setup) return { title: setup.title, detail: null, action: { label: setup.action, href: "/settings" } };
  if (isQuota(failure)) {
    return {
      title: TODAY_FREE_CHECKS_USED_UP,
      detail: <>Add your own OpenRouter key in <Link href="/settings" className="font-semibold underline underline-offset-2">Settings</Link> to keep going.</>,
    };
  }
  if (failure.code === "budget_exhausted") {
    return {
      title: "The free demo is used up.",
      detail: <>Add your own OpenRouter key in <Link href="/settings" className="font-semibold underline underline-offset-2">Settings</Link> to keep going.</>,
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

// "3 words. The rest are not due yet." One line that says how big the round
// is and why it is not bigger.
export function roundSizeLine(words: number, note: string): string {
  return `${words} ${words === 1 ? "word" : "words"}. ${note}`;
}

export function noticeForAnswerFailure(failure: ApiFailure): string {
  const setup = SETUP_COPY[failure.code];
  if (setup) return `${setup.notice} Your answer wasn't checked.`;
  if (isQuota(failure)) return `${TODAY_FREE_CHECKS_USED_UP} Your answer wasn't checked.`;
  if (isAiOff(failure)) return "Checking isn't available today. Your answer wasn't checked.";
  if (failure.code === "not_found") return "This practice has ended.";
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

export function isShowableExample(example: string | null | undefined): example is string {
  return hasText(example) && !BLANK_EXAMPLE.test(example);
}

// Safe structural highlighting: split plain text around the target word;
// no markup from the model is ever rendered as HTML.
export function exampleSegments(example: string, word: string): { text: string; target: boolean }[] {
  const clean = example.replace(/[*_`]+/g, "");
  if (!word) return [{ text: clean, target: false }];
  const lower = clean.toLowerCase(); const needle = word.toLowerCase();
  const parts: { text: string; target: boolean }[] = [];
  let at = 0;
  for (;;) {
    const hit = lower.indexOf(needle, at);
    if (hit < 0) break;
    if (hit > at) parts.push({ text: clean.slice(at, hit), target: false });
    parts.push({ text: clean.slice(hit, hit + word.length), target: true });
    at = hit + word.length;
  }
  if (at < clean.length || parts.length === 0) parts.push({ text: clean.slice(at), target: false });
  return parts;
}

export function hintButtonLabel(hintLevel: number, hintStepCount: number): string | null {
  if (hintStepCount <= 0) return null;
  if (hintLevel <= 0) return "Hint";
  return hintLevel >= hintStepCount - 1 ? "Last hint" : "Another hint";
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
      disabled={disabled || pending || hintLevel >= hintStepCount}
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
      <p className={styles.sectionLabel}>Meaning</p>
      <p className={styles.meaning}>{answer.meaning}</p>
      {answer.correctAnswer ? (
        <>
          <p className={styles.sectionLabel}>Correct answer</p>
          <p className={styles.meaning}>{answer.correctAnswer}</p>
        </>
      ) : null}
      {answer.otherSenses?.length ? (
        <>
          <p className={styles.sectionLabel}>Also means</p>
          {answer.otherSenses.map((sense) => <p className={styles.alsoMeans} key={sense}>{sense}</p>)}
        </>
      ) : null}
      {showTranslation ? <p className={styles.translation}>Translation: {answer.translation}</p> : null}
      {showExample ? (
        <>
          <p className={styles.sectionLabel}>Example</p>
          <p className={styles.example}>{exampleSegments(answer.example.trim(), answer.word).map((part, i) => part.target ? <strong key={i}>{part.text}</strong> : <span key={i}>{part.text}</span>)}</p>
        </>
      ) : null}
    </>
  );
}

export interface PracticeSessionProps {
  client?: PracticeSessionClient;
  initialFixture?: PracticeFixtureName;
  learnerId?: string;
}

export function PracticeSession(props: PracticeSessionProps) {
  if (props.initialFixture || props.client) return <PracticeSessionBody {...props} />;
  return <PracticeSessionAccess />;
}

export function PracticeSessionLoading({ label }: { label: string }) {
  return (
    <div className={styles.viewport}>
      <div className="practice-session-shell">
        <section className={styles.window} aria-label="Practice session">
          <div className={styles.loadingContent} role="status">
            <div className={styles.progressTrack} aria-hidden="true">
              <span className={styles.progressIndeterminate} />
            </div>
            <p className={styles.loadingLine}>{label}</p>
          </div>
        </section>
      </div>
    </div>
  );
}

function PracticeSessionAccess() {
  const access = useAccess();
  const { result, reload } = useLoad(getMe);

  if (!result) return <PracticeSessionLoading label="Checking your access." />;

  if (isApiFailure(result)) {
    if (isUnauthorized(result)) return <GuestSessionRecovery />;
    return (
      <div className={styles.viewport}>
        <section className={styles.window} aria-label="Practice session">
          <div className={styles.errorScreen}>
            <h1 className={styles.endTitle}>We couldn&apos;t check access.</h1>
            <p className={styles.endLine}>Try again in a moment.</p>
            <footer className={styles.errorActions}>
              <Link className={styles.quietLink} href="/editor">Back to writing</Link>
              <Button className={styles.primaryButton} onClick={reload}>Try again</Button>
            </footer>
          </div>
        </section>
      </div>
    );
  }

  const identity = `${result.data.learner.id}:${result.data.accessMode}:${access.sessionRevision}`;
  return (
    <div className="relative h-full">
      {!result.data.aiEnabled && result.data.accessMode === "hosted" ? (
        <div className="absolute left-4 right-24 top-2 z-[80]"><DemoSpentNotice className="mx-auto max-w-xl" /></div>
      ) : null}
      <PracticeSessionBody key={identity} client={livePracticeSessionClient} learnerId={result.data.learner.id} />
    </div>
  );
}

function PracticeSessionBody({ client, initialFixture, learnerId }: PracticeSessionProps) {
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
  const [summary, setSummary] = useState<PracticeSessionFinishResponse | null>(start.summary);
  const [completed, setCompleted] = useState(start.completed);
  const [selected, setSelected] = useState<number | null>(start.selected);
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
  const pollTimedOutRef = useRef(false);
  const choiceRefs = useRef<Array<HTMLInputElement | null>>([]);
  const choiceGroupId = useId();
  const recallId = useId();

  const setScreen = (next: Screen) => {
    stageRef.current = next;
    setScreenState(next);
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
    const copy = friendlyFailure(failure, action, { localDesktop: access.session?.localDesktop ?? false });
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
    if (learnerId) writeCompletedPracticeSummary(learnerId, result.data);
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
      if (pollTimedOutRef.current || readinessRef.current.status === "failed") {
        setScreen({
          name: "error",
          title: "More exercises aren't ready.",
          detail: "Try a fresh round in a moment.",
          retry: "prepare",
        });
      } else {
        setScreen({ name: "waiting" });
      }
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
    await withLock(async () => {
      setNotice(null);
      const result = await answerGrammarRewrite(grammarTask.id, text);
      if (!result.ok) {
        if (isUnauthorized(result)) markSessionLost();
        else setNotice("We couldn't check that. Try again in a moment.");
        return;
      }
      setGrammarResult(result.data);
    });
  };

  const leaveGrammar = async (skip: boolean) => {
    if (!sessionId || !grammarTask) return;
    const task = grammarTask;
    await withLock(async () => {
      // A skip is stored as a skip and never counts against the point.
      if (skip && !initialFixture) await skipGrammarRewrite(task.id);
      setGrammarTask(null);
      setGrammarResult(null);
      setNotice(null);
      await loadNext(sessionId);
    });
  };

  const startSession = async (startAnotherRound = false) => {
    setNotice(null);
    if (startAnotherRound) clearCompletedPracticeSummary(learnerId);
    await withLock(async () => {
      activeRunRef.current?.controller.abort();
      const run: ActiveRun = {
        controller: new AbortController(),
        generation: ++generationRef.current,
      };
      activeRunRef.current = run;
      pollTimedOutRef.current = false;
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
      const active = startAnotherRound
        ? null
        : await sessionClient.active({ signal: run.controller.signal });
      if (!isCurrentRun(run)) return;
      if (active && isApiFailure(active)) {
        setFailure(active, "prepare");
        return;
      }
      if (active && !isApiFailure(active) && active.data.session) {
        const resumed = active.data.session;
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
      if (!startAnotherRound && learnerId) {
        const completedSummary = readCompletedPracticeSummary(learnerId);
        if (completedSummary) {
          setReadiness({
            sessionId: completedSummary.sessionId,
            ready: completedSummary.total,
            total: completedSummary.total,
            status: "finished",
            canStart: false,
            answered: completedSummary.answered,
          });
          setSessionId(completedSummary.sessionId);
          setCompleted(completedSummary.answered);
          setSummary(completedSummary);
          setScreen({ name: "end" });
          return;
        }
      }
      const result = await sessionClient.prepare(
        { requestId: newRequestId(), size: 8 },
        { signal: run.controller.signal },
      );
      if (!isCurrentRun(run)) return;
      if (isApiFailure(result)) {
        setFailure(result, "prepare");
        return;
      }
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

  const submitAnswer = async (dontKnow = false) => {
    if (!sessionId || !exercise) return;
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
        if (isUnauthorized(result)) markSessionLost();
        else setNotice(noticeForAnswerFailure(result));
        return;
      }
      if (!initialFixture) clearPendingPracticeAnswer(sessionId);
      setHintBlocks([]);
      setAnswerWasDontKnow(dontKnow);
      setAnswer(result.data.answer);
      setScreen({ name: "answer" });
    });
  };

  // Moving on without answering: the server stores a skip (never a miss), and
  // the next task opens at once because there is no answer card to read.
  const skipExercise = async () => {
    if (!sessionId || !exercise) return;
    const run = activeRunRef.current;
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
      await loadNext(sessionId, run);
    });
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
    if (!sessionId || !exercise || hintLevel >= exercise.hintStepCount || hintPending) return;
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
      await loadNext(sessionId, run);
    });
  };

  // "Try again" sends the answer again while its text or choice is still there;
  // otherwise it goes back to the question.
  const canTryAnswerAgain = Boolean(exercise)
    && (exercise?.answerMode !== "choice" ? typedAnswer.trim().length > 0 : selected !== null)
    && !busy && !sessionLost;
  const retry = () => {
    if (screen.name !== "error") return;
    if (screen.retry === "prepare") void startSession();
    else if (screen.retry === "finish" && sessionId) void withLock(() => finishSession(sessionId));
    else if (screen.retry === "next" && sessionId) void withLock(() => loadNext(sessionId));
    else if (screen.retry === "answer") void submitAnswer();
  };

  const continueAnswer = async () => {
    if (!sessionId) return;
    if (exercise?.familiarityQuestion && !exercise.familiarity) {
      setScreen({ name: "familiarity" });
      return;
    }
    await withLock(async () => {
      setCompleted((value) => Math.min(value + 1, readinessRef.current.total));
      await loadNext(sessionId);
    });
  };

  useEffect(() => {
    mountedRef.current = true;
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
        if (name === "preparing" || name === "waiting") {
          pollTimedOutRef.current = true;
          setScreen({ name: "error", title: "Practice is taking too long.", detail: "Try a fresh round in a moment.", retry: "prepare" });
        } else {
          pollTimedOutRef.current = true;
          setNotice("More exercises are still preparing. Your answers are saved.");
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
          pollTimedOutRef.current = true;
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
      // IME composition: Enter confirms the composed text, it must not submit.
      if (event.isComposing || event.keyCode === 229) return;
      if (event.repeat) {
        if (event.key === "Enter") event.preventDefault();
        return;
      }
      const target = event.target;
      const element = target instanceof HTMLElement ? target : null;
      const typing = element?.isContentEditable
        || (element instanceof HTMLInputElement && element.type === "text")
        || element instanceof HTMLTextAreaElement;
      const onButton = Boolean(element?.closest("button") || element?.closest("a"));

      // The review menu handles its own Escape (close + refocus its trigger);
      // this document handler must not then move focus to Exit practice.
      // Checked via the DOM because this listener's closure can be stale.
      if (event.key === "Escape" && (element?.closest('[role="menu"][aria-label="More actions"]') || element?.closest('button[aria-haspopup="menu"][aria-expanded="true"]'))) return;
      if (event.key === "Escape" && (screen.name === "exercise" || screen.name === "answer" || screen.name === "familiarity")) {
        event.preventDefault();
        document.querySelector<HTMLAnchorElement>(".practice-session-exit-link")?.focus();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        if (screen.name === "exercise" && exercise?.answerMode === "output") {
          event.preventDefault();
          void submitAnswer();
        }
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;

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

  const prevScreenNameRef = useRef(screen.name);
  const answerFocusPendingRef = useRef(false);
  useEffect(() => {
    if (screen.name === "answer" && prevScreenNameRef.current !== "answer") answerFocusPendingRef.current = true;
    prevScreenNameRef.current = screen.name;
    if (screen.name !== "answer") answerFocusPendingRef.current = false;
    // Continue may still be disabled while the check finishes; focus it once enabled.
    if (answerFocusPendingRef.current && screen.name === "answer" && !busy) {
      answerFocusPendingRef.current = false;
      continueButtonRef.current?.focus();
    }
  }, [screen.name, busy]);

  const checkForm = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitAnswer();
  };

  if (screen.name === "invite") {
    return <div className={styles.invite}><GuestSessionRecovery /></div>;
  }

  const total = Math.max(1, readiness.total || 8);
  const activeIndex = Math.min(completed, total - 1);
  const shownProgress = screen.name === "answer" || screen.name === "familiarity" ? Math.min(completed + 1, total) : completed;
  const progressLabel = `${shownProgress} of ${total} exercises`;
  const answerRevealed = Boolean(answer?.dontKnow || answerWasDontKnow);
  const exerciseTextLength = exercise
    ? exercise.sentence.length + exercise.prompt.length + (exercise.options ?? []).reduce((sum, option) => sum + option.length, 0)
    : 0;
  const denseExercise = screen.name === "exercise" && exercise !== null && (
    exercise.sentence.length > 180
    || exercise.prompt.length > 100
    || (exercise.options ?? []).some((option) => option.length > 80)
    || exerciseTextLength > 600
  );
  return (
    <div className={styles.viewport}>
      <div className="practice-session-shell">
        {screen.name === "exercise" || screen.name === "answer" || screen.name === "familiarity" || screen.name === "grammar" ? (
          <div className={styles.topRow}>
            <div className={styles.progressHeader} role="progressbar" aria-label={progressLabel} aria-valuemin={0} aria-valuemax={total} aria-valuenow={shownProgress}>
              {Array.from({ length: total }, (_, index) => (
                <span key={index} className={index < shownProgress ? styles.segmentDone : index === activeIndex ? styles.segmentCurrent : styles.segment} />
              ))}
            </div>
            <nav className={styles.sessionNavigation} aria-label="Practice session actions">
              <Link className={styles.exitLink} href="/">Exit practice</Link>
            </nav>
          </div>
        ) : null}
        {screen.name === "exercise" && completed === 0 && readiness.note ? (
          <p className={styles.roundNote}>{roundSizeLine(readiness.total, readiness.note)}</p>
        ) : null}
        <section className={styles.window} aria-label="Practice session">
        {sessionLost ? <GuestSessionRecovery /> : null}
        {screen.name === "boot" || screen.name === "preparing" || screen.name === "loading-next" || screen.name === "waiting" ? (
          <div className={styles.loadingContent} role="status" aria-live="polite">
            <div
              className={styles.progressTrack}
              aria-label={screen.name === "boot" ? "Preparing practice" : `${readiness.ready} of ${readiness.total} exercises ready`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={screen.name === "boot" ? undefined : readiness.total}
              aria-valuenow={screen.name === "boot" ? undefined : readiness.ready}
            >
              <span
                className={screen.name === "boot" ? styles.progressIndeterminate : styles.progressFill}
                style={screen.name === "boot" ? undefined : { width: `${readiness.total ? (readiness.ready / readiness.total) * 100 : 0}%` }}
              />
            </div>
            <p className={styles.loadingLine}>
              {screen.name === "waiting" ? "Your next exercise is getting ready."
                : screen.name === "loading-next" ? "Opening your next exercise."
                  : "Preparing your practice."}
            </p>
            {readiness.note ? <p className={styles.roundNote}>{roundSizeLine(readiness.total, readiness.note)}</p> : null}
          </div>
        ) : null}

        {screen.name === "exercise" && exercise ? (
          <>
          <form className={`${styles.sessionForm} ${denseExercise ? styles.denseContent : ""}`} onSubmit={checkForm}>
            <div className={styles.sessionBody}>
              <p className={styles.eyebrow}>{TASK_CAPTIONS[exercise.taskType]}</p>
              {showWordOfDay(exercise) ? <p className={styles.wordOfDay}>Word of the day</p> : null}
              {exercise.answerMode === "output" ? (
                <>
                  <h1 className={styles.exerciseWord}>{exercise.instruction.match(/“([^”]+)”/)?.[1] ?? exercise.prompt}</h1>
                  <label className={styles.fieldLabel} htmlFor={recallId}>{exercise.prompt}</label>
                </>
              ) : (
                <p className={styles.instruction}>{exercise.instruction}</p>
              )}
              {showWordOfDay(exercise) ? <p className={styles.situation}>{exercise.situation?.trim()}</p> : null}
              {exercise.sentence ? <p className={styles.hero}>{renderMarkedExpression(exercise.sentence, exercise.markedExpression)}</p> : null}
              {exercise.taskType === "meaning_to_word" || exercise.taskType === "context_recall" ? (
                <div className={styles.meaningCue}>
                  <p className={styles.sectionLabel}>Meaning</p>
                  <p className={styles.promptText}>{exercise.prompt}</p>
                </div>
              ) : null}
              {exercise.answerMode === "typed" ? (
                <div className={styles.recallField}>
                  <label className={styles.srOnly} htmlFor={recallId}>Your answer</label>
                  <input
                    id={recallId}
                    type="text"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={typedAnswer}
                    onChange={(event) => setTypedAnswer(event.target.value)}
                    disabled={busy || sessionLost}
                    placeholder="Type your answer"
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
                    placeholder={exercise.taskType === "define_in_own_words" ? "Explain the expression in English" : "Write your sentence in English"}
                    initialState={voiceFixtureState(initialFixture)}
                  />
                </div>
              ) : (
                <fieldset className={styles.optionGrid} aria-describedby={`${choiceGroupId}-hint`}>
                  <legend className={styles.srOnly}>Choose one answer</legend>
                  {exercise.options?.map((option, index) => (
                    <label className={`${styles.option} ${selected === index ? styles.optionSelected : ""}`} key={`${index}-${option}`}>
                      <input
                        ref={(node) => { choiceRefs.current[index] = node; }}
                        type="radio"
                        name={choiceGroupId}
                        value={option}
                        checked={selected === index}
                        onChange={() => setSelected(index)}
                        disabled={busy || sessionLost}
                      />
                      <span className={styles.optionNumber} aria-hidden="true">{index + 1}</span>
                      <span>{option}</span>
                    </label>
                  ))}
                  <span id={`${choiceGroupId}-hint`} className={styles.srOnly}>Use the number keys one through four to choose.</span>
                </fieldset>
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
          </>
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
            <div className={`${styles.verdictBand} ${answerRevealed ? styles.verdictUnknown : answer.aiVerdict === "unavailable" ? styles.verdictUnknown : answer.aiVerdict === "pass" || (answer.aiVerdict === null && answer.correct) ? styles.verdictCorrect : answer.aiVerdict === "almost" ? styles.verdictAlmost : styles.verdictWrong}`}>
              <p className={styles.resultLabel} role="status">
                <span className={styles.verdictIcon} aria-hidden="true">{answerRevealed || answer.aiVerdict === "unavailable" ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="M12 11v6M12 7.2v.1" /></svg> : answer.aiVerdict === "almost" ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="M6 12h12" /></svg> : answer.aiVerdict === "pass" || (answer.aiVerdict === null && answer.correct) ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg> : <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>}</span>
                {answerRevealed ? "Here’s the answer" : answer.aiVerdict === "unavailable" ? "Not checked" : answer.aiVerdict === "pass" || (answer.aiVerdict === null && answer.correct) ? "Correct" : answer.aiVerdict === "almost" ? "Almost" : "Not quite"}
              </p>
              {answerRevealed ? (
                <p className={styles.feedbackSummary}>No problem. Read the meaning and the example, and it will come back soon.</p>
              ) : answer.feedback ? (
                <p className={styles.feedbackSummary}>{answer.feedback}</p>
              ) : null}
              {!answerRevealed && answer.yourAnswer ? <p className={styles.returns}>Your answer: “{answer.yourAnswer}”</p> : null}
              {!answerRevealed && answer.spellingCorrection ? <p className={styles.returns}>Spelling: {answer.spellingCorrection}</p> : null}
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
                <h1 className={styles.word}>{answer.word}</h1>
                <WordReason reason={answer.reason} />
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
              <span className={styles.returns}>{answer.comesBackText === "hidden from practice" ? "Hidden from practice." : answer.comesBackText === "No schedule change" ? "The review schedule stays the same." : `Next review: ${answer.comesBackText}.`}</span>
              <button ref={continueButtonRef} className={styles.primaryButton} type="button" onClick={() => void continueAnswer()} disabled={busy || sessionLost}>
                {busy ? "Continuing…" : <>Continue<span className={styles.keyCap} aria-hidden="true">↵</span></>}
              </button>
            </footer>
          </div>
        ) : null}

        {screen.name === "familiarity" && exercise && answer ? (
          <div className={styles.familiarityScreen}>
            <div className={styles.answerBody}>
              <p className={styles.eyebrow}>Quick question</p>
              <h1 className={styles.familiarityWord}>{answer.word}</h1>
              <p className={styles.instruction}>How well did you know it before today?</p>
              <div className={styles.familiarityOptions} role="radiogroup" aria-label="How well did you know it">
                {FAMILIARITY_CHOICES.map(({ rating, label, hint }, index) => (
                  <button className={styles.familiarityOption} key={rating} type="button" role="radio" aria-checked={exercise.familiarity === rating} disabled={busy || sessionLost || familiaritySaved} onClick={() => void submitFamiliarity(rating)}>
                    <span className={styles.optionNumber} aria-hidden="true">{index + 1}</span>
                    <span className={styles.familiarityText}>
                      <span>{label}</span>
                      <span className={styles.familiarityHint}>{hint}</span>
                    </span>
                  </button>
                ))}
              </div>
              {familiaritySaved ? <p className={styles.savedLine} role="status">Saved</p> : null}
              {notice ? <p className={styles.notice} role="status">{notice}</p> : null}
            </div>
          </div>
        ) : null}

        {screen.name === "end" && summary && summary.answered === 0 && (summary.unchecked ?? 0) > 0 ? (
          // The model could not check anything: the round did not happen, so it
          // is never called complete. One status line says what happened.
          <div className={styles.endScreen} aria-label="Practice not checked">
            <StatusLine
              problem={{ kind: "not_checked" }}
              onAction={() => void startSession(true)}
            />
            <p className={styles.endLine}>Your answers were not counted. These words come back next round.</p>
            <footer className={styles.endActions}>
              <Link className={styles.quietLink} href="/editor">Back to writing</Link>
            </footer>
          </div>
        ) : null}

        {screen.name === "end" && summary && !(summary.answered === 0 && (summary.unchecked ?? 0) > 0) ? (
          <div className={styles.endScreen} aria-label={(summary.unchecked ?? 0) > 0 ? "Practice partly checked" : "Practice complete"}>
            {(summary.unchecked ?? 0) > 0 ? (
              <StatusLine problem={{ kind: "not_checked" }} onAction={() => void startSession(true)} />
            ) : (
              <p className={styles.endEyebrow}>Practice complete</p>
            )}
            <h1 className={styles.endTitle}>
              {summary.answered === 0 && (summary.skipped ?? 0) > 0
                ? "You skipped this round"
                : `${summary.correct} of ${summary.answered} answers correct`}
              {summary.answered > 0 && (summary.skipped ?? 0) > 0 ? `, ${summary.skipped} skipped` : ""}
            </h1>
            <p className={styles.endLine}>
              You spent {summary.durationSeconds < 60
                ? "less than a minute"
                : `${summary.durationMinutes} ${summary.durationMinutes === 1 ? "minute" : "minutes"}`} in this round.
            </p>
            <PracticeSummary words={summary.words} />
            {summary.nextRoundAvailable === false || summary.total === 0 ? (
              <p className={styles.endLine}>
                {summary.nextRoundText
                  ? `The next round will be ready ${summary.nextRoundText}.`
                  : "There is nothing due right now. New words will arrive soon."}
              </p>
            ) : (
              <p className={styles.endLine}>
                We’ll bring these words back when they’re due.
                {summary.nextRoundNote && summary.nextRoundSize !== undefined
                  ? ` Next round: ${roundSizeLine(summary.nextRoundSize, summary.nextRoundNote)}`
                  : ""}
              </p>
            )}
            <footer className={styles.endActions}>
              <Link className={styles.quietLink} href="/editor">Back to writing</Link>
              <button
                className={styles.primaryButton}
                type="button"
                onClick={() => void startSession(true)}
                disabled={busy || sessionLost || summary.nextRoundAvailable === false || summary.total === 0}
              >
                {busy ? "Preparing…" : "Start another round"}
              </button>
            </footer>
            {summary.showToolsInvitation ? (
              <aside className={styles.toolsInvitation}>
                <p className={styles.toolsInvitationTitle}>Take gloss with you</p>
                <p className={styles.endLine}>Add writing checks and word capture to the places you already work.</p>
                <Link className={styles.toolsInvitationLink} href="/settings#tools">Set up your tools</Link>
              </aside>
            ) : null}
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
        </section>
      </div>
    </div>
  );
}
