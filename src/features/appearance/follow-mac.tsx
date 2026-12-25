"use client";

import { useEffect } from "react";
import { getAppearance } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import { applyAppearance } from "./theme";

// The person changes it in the app's window beside this one, so a page that
// can be seen asks its own engine on this computer every few seconds.
const POLL_MS = 3_000;

// `known`: the page is already sure that it comes from the engine of the app.
export function FollowMacAppearance({ known = false }: { known?: boolean }) {
  const access = useAccess();
  const onThisMac = known || access.session?.localDesktop === true;
  useEffect(() => {
    if (!onThisMac) return;
    let stopped = false;
    const read = async () => {
      if (document.visibilityState !== "visible") return;
      const answer = await getAppearance();
      if (!stopped && answer.ok) applyAppearance(answer.data.appearance);
    };
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    const now = () => void read();
    window.addEventListener("focus", now);
    document.addEventListener("visibilitychange", now);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", now);
      document.removeEventListener("visibilitychange", now);
    };
  }, [onThisMac]);
  return null;
}
