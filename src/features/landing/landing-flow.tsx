import { connection } from "next/server";
import { requireLearner } from "@/server/auth/request";
import { UnauthorizedError } from "@/server/errors";
import { hasCompletedOnboarding } from "@/server/learning/onboarding/completion";
import { todayPracticePlan } from "@/server/practice/round-size";
import { Landing, type TodayPlanLine } from "./landing";

// The first action on the landing page depends on whether this visitor has already
// finished onboarding: a finished learner goes straight to practice, and sees what
// is waiting there today.
export async function LandingFlow() {
  await connection();
  let startPracticeHref = "/onboarding";
  let today: TodayPlanLine | null = null;
  try {
    const learner = await requireLearner();
    if (hasCompletedOnboarding(learner.id)) {
      startPracticeHref = "/practice";
      // The line is a convenience: the page never fails because of it.
      try {
        const plan = todayPracticePlan(learner.id);
        if (plan) today = { words: plan.words, minutes: plan.minutes, note: plan.note };
      } catch {
        today = null;
      }
    }
  } catch (error) {
    if (!(error instanceof UnauthorizedError)) throw error;
  }
  return <Landing startPracticeHref={startPracticeHref} today={today} />;
}
