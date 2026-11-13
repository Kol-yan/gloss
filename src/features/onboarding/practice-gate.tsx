"use client";

import { AccessFallback } from "@/features/api/access-gate";

// The guest session is created in the browser on the first visit. When the
// server render did not have a learner yet, try the free guest path and only
// then fall back to the visitor's own OpenRouter key. Practice itself never
// starts before onboarding.
export function PracticeEntryGate() {
  return (
    <AccessFallback
      heading="Continue with your own OpenRouter key"
      lede="Free guest access is unavailable right now. Add your own OpenRouter key to start practicing."
      loadingLabel="Getting your workspace ready."
    />
  );
}
