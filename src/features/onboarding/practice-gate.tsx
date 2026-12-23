"use client";

import { AccessFallback } from "@/features/api/access-gate";
import { guestUnavailableLede, OWN_KEY_HEADING } from "@/shared/provider-key-copy";

// The guest session is created in the browser on the first visit. When the
// server render did not have a learner yet, try the free guest path and only
// then fall back to the visitor's own provider key. Practice itself never
// starts before onboarding.
export function PracticeEntryGate() {
  return (
    <AccessFallback
      heading={OWN_KEY_HEADING}
      lede={guestUnavailableLede("start practicing")}
      loadingLabel="Getting your workspace ready."
    />
  );
}
