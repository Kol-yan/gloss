"use client";

import { AccessFallback } from "@/features/api/access-gate";

// The session is created in the browser on the first visit. Practice itself
// never starts before onboarding.
export function PracticeEntryGate() {
  return <AccessFallback />;
}
