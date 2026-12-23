"use client";

import Link from "next/link";
import { useEffect, type ReactNode } from "react";
import { EmptyState } from "@/components/empty-state";
import { Button, buttonClasses } from "@/components/ui/button";

export type ErrorPageProps = { error: unknown; retry: () => void };

// A page broke while it was drawn. Says what is safe, retries, and always
// offers another way out. The error itself never reaches the screen.
export function ErrorScreen({ error, retry, title = "This page didn't load.", children, back }: ErrorPageProps & {
  title?: string;
  children: ReactNode;
  back: { href: string; label: string };
}) {
  useEffect(() => {
    // The name only: a message can repeat what the learner wrote.
    console.error("[gloss] page error:", error instanceof Error ? error.name : typeof error);
  }, [error]);

  return (
    <div role="alert">
      <EmptyState
        eyebrow="Something went wrong"
        title={title}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onClick={() => retry()}>Try again</Button>
            <Link href={back.href} className={buttonClasses("quiet")}>{back.label}</Link>
          </div>
        }
      >
        {children}
      </EmptyState>
    </div>
  );
}
