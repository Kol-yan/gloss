"use client";

import { ErrorScreen, type ErrorPageProps } from "@/components/error-screen";

export default function PracticeError(props: ErrorPageProps) {
  return (
    <ErrorScreen {...props} title="Practice stopped." back={{ href: "/editor", label: "Back to writing" }}>
      Your checked answers are saved.
    </ErrorScreen>
  );
}
