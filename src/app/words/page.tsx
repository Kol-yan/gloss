import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { LoadingState } from "@/components/load-states";
import { AccessFallback } from "@/features/api/access-gate";
import { ExpressionsSession } from "@/features/expressions/expressions-session";
import { requireLearner } from "@/server/auth/request";
import { UnauthorizedError } from "@/server/errors";

export const metadata: Metadata = { title: "My words" };

export default function WordsPage() {
  return (
    <Suspense fallback={<LoadingState label="Loading your words" />}>
      <WordsContent />
    </Suspense>
  );
}

async function WordsContent() {
  await connection();
  let learner;
  try { learner = await requireLearner(); }
  catch (error) { if (!(error instanceof UnauthorizedError)) throw error; }
  if (!learner) {
    return (
      <AccessFallback
        heading="Continue with your own OpenRouter key"
        lede="Free guest access is unavailable right now. Add your own OpenRouter key to see your words."
        loadingLabel="Getting your workspace ready."
      />
    );
  }
  return <ExpressionsSession />;
}
