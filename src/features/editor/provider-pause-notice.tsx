"use client";

import { useEffect, useState } from "react";
import { providerPauseNoticeMessage } from "@/shared/suggestions/ui/card";
import { fallbackSettingsTarget } from "@/shared/suggestions/ui/fallback-link";
import type { ProviderPause } from "./types";

export function ProviderPauseNotice({ pause }: { pause: ProviderPause | null }) {
  const [now, setNow] = useState<number | null>(null);
  const retryAt = pause?.retryAt;

  useEffect(() => {
    if (retryAt === undefined) return;
    const refresh = setTimeout(() => setNow(Date.now()), 0);
    const delay = retryAt - Date.now();
    const expiry = delay > 0 ? setTimeout(() => setNow(Date.now()), delay) : null;
    return () => {
      clearTimeout(refresh);
      if (expiry) clearTimeout(expiry);
    };
  }, [retryAt]);

  if (!pause) return null;
  const message = providerPauseNoticeMessage(pause.retryAt, now, pause.fallbackConfigured);
  if (!message) return null;
  const target = fallbackSettingsTarget(pause.task);

  return (
    <div role="status" className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-field border border-caution/30 bg-caution/10 px-2.5 py-2 text-xs leading-snug text-caution">
      <span>{message}</span>
      {pause.fallbackConfigured === false ? (
        <a href={target.href} aria-label={target.ariaLabel} className="shrink-0 font-semibold text-accent underline underline-offset-2">
          Set a fallback
        </a>
      ) : null}
    </div>
  );
}
