"use client";

import { useEffect, useState } from "react";
import { StatusLine } from "@/components/status-line";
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

  if (!pause || !Number.isFinite(pause.retryAt) || (now !== null && pause.retryAt <= now)) return null;
  const target = fallbackSettingsTarget(pause.task);

  return (
    <div className="mb-2">
      <StatusLine
        key={`${pause.retryAt}:${pause.fallbackConfigured}`}
        problem={{ kind: "paused", retryAtMs: pause.retryAt, fallbackConfigured: pause.fallbackConfigured, task: pause.task }}
        link={{ href: target.href, label: target.ariaLabel }}
        bare
      />
    </div>
  );
}
