"use client";

import { ErrorScreen, type ErrorPageProps } from "@/components/error-screen";

export default function PageError(props: ErrorPageProps) {
  return <ErrorScreen {...props} back={{ href: "/", label: "Go to the start page" }}>Please try again in a moment.</ErrorScreen>;
}
