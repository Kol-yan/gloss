"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LoadingState } from "@/components/load-states";
import { AccessUnavailable, LocalDesktopPanel } from "@/components/workspace-access";
import { startSession } from "./client";
import { useAccess } from "./use-access";

export function AccessFallbackBody({ unavailable, localDesktop = false }: {
  unavailable: boolean;
  localDesktop?: boolean;
}) {
  if (!unavailable) return <LoadingState label="Getting your workspace ready." />;
  return localDesktop ? <LocalDesktopPanel /> : <AccessUnavailable />;
}

// Shown when the page was rendered without a session: the browser starts one
// and goes on to the next learning step. A browser that only the Mac app can
// sign in gets the way there.
export function AccessFallback({ nextHref = "/onboarding" }: { nextHref?: string }) {
  const router = useRouter();
  const { session } = useAccess();
  const [unavailable, setUnavailable] = useState(false);
  const [localDesktop, setLocalDesktop] = useState(false);

  useEffect(() => {
    let active = true;
    void startSession().then((result) => {
      if (active && result !== "ready") {
        setUnavailable(true);
        setLocalDesktop(result === "local_desktop");
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (session) router.replace(nextHref);
  }, [nextHref, router, session]);

  return <AccessFallbackBody unavailable={unavailable} localDesktop={localDesktop} />;
}
