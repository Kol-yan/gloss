"use client";

// Replaces the whole document when the root layout itself breaks, so it brings
// its own page and styles.
import { ErrorScreen, type ErrorPageProps } from "@/components/error-screen";
import "./globals.css";

export default function GlobalError(props: ErrorPageProps) {
  return (
    <html lang="en" className="antialiased">
      <body className="flex h-dvh flex-col">
        <title>gloss</title>
        <main className="min-h-0 flex-1 overflow-y-auto">
          <ErrorScreen {...props} back={{ href: "/", label: "Go to the start page" }}>Please try again in a moment.</ErrorScreen>
        </main>
      </body>
    </html>
  );
}
