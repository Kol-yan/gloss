"use client";

import { ErrorScreen, type ErrorPageProps } from "@/components/error-screen";

export default function EditorError(props: ErrorPageProps) {
  return (
    <ErrorScreen {...props} title="The editor stopped." back={{ href: "/", label: "Go to the start page" }}>
      Your text is kept in this tab.
    </ErrorScreen>
  );
}
