"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LoadingState } from "@/components/load-states";
import { ProviderKeyForm } from "@/components/provider-access";
import { bootstrapGuestAccess } from "./client";
import { useAccess } from "./use-access";

// Shown when the free guest enrollment is not available: the visitor can enter
// an OpenRouter key in place and continue, instead of reaching a dead end that
// only points at Settings.
export function KeyEntryPanel({ heading, lede, onReady }: {
  heading: string;
  lede: string;
  onReady?: () => void;
}) {
  return (
    <section className="mx-auto mt-6 flex w-full max-w-lg flex-col gap-4 rounded-tile border border-line bg-card p-5 text-left shadow-card">
      <div>
        <h1 className="text-xl font-semibold">{heading}</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-muted">{lede}</p>
      </div>
      <ProviderKeyForm compact onReady={onReady} />
    </section>
  );
}

export function AccessFallbackBody({ unavailable, heading, lede, loadingLabel, onReady }: {
  unavailable: boolean;
  heading: string;
  lede: string;
  loadingLabel: string;
  onReady?: () => void;
}) {
  if (!unavailable) return <LoadingState label={loadingLabel} />;
  return <KeyEntryPanel heading={heading} lede={lede} onReady={onReady} />;
}

// Tries the free guest path first, so Turnstile and guest caps keep working.
// The global AccessBootstrap widget completes Turnstile verification when it is
// configured; the page still offers the own-key form meanwhile, so a visitor
// is never stuck on loading. A visitor who already has
// a session is sent to the next learning step.
export function AccessFallback({ heading, lede, loadingLabel, nextHref = "/onboarding" }: {
  heading: string;
  lede: string;
  loadingLabel: string;
  nextHref?: string;
}) {
  const router = useRouter();
  const { session } = useAccess();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    void bootstrapGuestAccess().then((result) => {
      if (active && result.kind !== "ready") setUnavailable(true);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (session) router.replace(nextHref);
  }, [nextHref, router, session]);

  return (
    <AccessFallbackBody
      unavailable={unavailable}
      heading={heading}
      lede={lede}
      loadingLabel={loadingLabel}
      onReady={() => router.replace(nextHref)}
    />
  );
}
