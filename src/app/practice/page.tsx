import type { Metadata } from "next";
import { Suspense } from "react";
import { PracticeSession, PracticeSessionLoading } from "@/components/practice-session";
import type { PracticeFixtureName } from "@/lib/practice-session-fixtures";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { requireLearner } from "@/server/auth/request";
import { UnauthorizedError } from "@/server/errors";
import { hasCompletedOnboarding } from "@/server/learning/onboarding/completion";
import { PracticeEntryGate } from "@/features/onboarding/practice-gate";

export const metadata: Metadata = { title: "Practice" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const FIXTURES: PracticeFixtureName[] = [
  "flow", "preparing", "recognise", "meaning", "gap", "recall", "correct", "wrong", "end", "end-long", "end-wait", "end-empty", "end-mixed", "end-errors", "end-clean", "define-context", "wrong-choice", "end-unchecked", "end-partly-unchecked", "short-round", "waiting", "error",
  "cloze", "meaning-recognition", "definition-match", "collocation-fill", "meaning-to-word", "meaning-to-word-hint", "context-recall", "example-completion",
  "define-in-own-words", "fallback-task", "use-in-sentence", "word-of-day", "round-wait",
  "voice-final", "voice-recording", "voice-text", "voice-error",
  "grammar-rewrite", "grammar-answer",
  "hint-1", "hint-2", "hint-3", "no-hints", "one-hint", "two-hints", "sparse-answer", "first-ready",
  "resume-hints", "review", "new-word", "phrase-answer", "hidden-word", "reactions-open", "familiarity", "model-feedback", "quota-answer", "quota-error", "loading",
  "setup-key-missing", "setup-model-unselected", "setup-key-rejected",
];

function fixtureName(value: string | string[] | undefined): PracticeFixtureName | undefined {
  if (typeof value !== "string") return undefined;
  return FIXTURES.includes(value as PracticeFixtureName) ? value as PracticeFixtureName : undefined;
}

export default function PracticePage({ searchParams }: { searchParams: SearchParams }) {
  return (
    <Suspense fallback={<PracticeSessionLoading label="Preparing your practice." />}>
      <PracticePageContent searchParams={searchParams} />
    </Suspense>
  );
}

async function PracticePageContent({ searchParams }: { searchParams: SearchParams }) {
  const query = await searchParams;
  const fixturesEnabled = process.env.NODE_ENV !== "production" || process.env.GLOSS_PRACTICE_FIXTURES === "true";
  const fixture = fixturesEnabled ? fixtureName(query.fixture) : undefined;
  if (!fixture) {
    await connection();
    let learner;
    try { learner = await requireLearner(); }
    catch (error) { if (!(error instanceof UnauthorizedError)) throw error; }
    if (learner && !hasCompletedOnboarding(learner.id)) redirect("/onboarding");
    if (!learner) return <PracticeEntryGate />;
  }
  const expressionId = typeof query.expression === "string" ? query.expression : undefined;

  // Next up sends its words as one list. A foreign or broken id in it is
  // ignored later, so a stale link still opens practice.
  const expressionIds = typeof query.expressions === "string" ? query.expressions.split(",") : undefined;

  return <PracticeSession initialFixture={fixture} expressionId={expressionId} expressionIds={expressionIds} />;
}
