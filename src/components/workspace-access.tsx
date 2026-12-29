"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/button";
import { KeyHint } from "@/components/key-hint";
import { DEMO_USED_UP, NO_WORKSPACE_ADD_KEY, WORKSPACE_NOT_READY } from "@/shared/provider-key-copy";
import { startSession } from "@/features/api/client";
import { useAccess } from "@/features/api/use-access";
import { isPublicPath } from "@/lib/public-paths";

// Reading the landing page, the install guide or the privacy policy must not
// start a workspace. Onboarding and practice start one themselves.
export function startsNoSession(pathname: string): boolean {
  return isPublicPath(pathname) || pathname === "/onboarding" || pathname === "/practice";
}

// A single root-layout component signs a new browser in, in the background.
export function AccessBootstrap() {
  const pathname = usePathname();
  const { sessionRevision } = useAccess();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (startsNoSession(pathname)) return;
    let active = true;
    // A browser that only the Mac app can sign in is no failure: the page's own
    // LocalDesktopPanel explains the way.
    void startSession().then((result) => { if (active) setUnavailable(result === "unavailable"); });
    return () => { active = false; };
  }, [pathname, sessionRevision]);

  if (startsNoSession(pathname) || !unavailable) return null;
  return (
    <div role="alert" className="fixed bottom-20 right-2 z-[60] max-w-sm rounded-card bg-card p-4 shadow-card">
      {NO_WORKSPACE_ADD_KEY} <Link href="/settings" className="underline">Open Settings</Link>
    </div>
  );
}

export function LocalDesktopPanel() {
  return (
    <section className="mx-auto mt-6 flex w-full max-w-lg flex-col gap-4 rounded-tile border border-line bg-card p-5 text-left shadow-card">
      <div>
        <h1 className="text-xl font-semibold">Open this page from the gloss app</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-muted">
          In the gloss app, go to General and choose “Copy link” beside Open Practice, then paste
          the link in this browser. It works once and expires soon. No provider key is needed
          here.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-ink-muted">
          <a className="underline" href="gloss://settings/general">Open gloss</a>
        </p>
      </div>
    </section>
  );
}

// The session ended while the page was open. Nothing starts by itself: the
// learner may still want to copy what is on the screen.
export function SessionRecovery({ className = "" }: { className?: string }) {
  const [starting, setStarting] = useState(false);
  const [localDesktop, setLocalDesktop] = useState(false);
  const [failed, setFailed] = useState(false);
  const retry = async () => {
    if (starting) return;
    setStarting(true);
    setFailed(false);
    const result = await startSession();
    if (result === "ready") {
      window.location.reload();
      return;
    }
    setLocalDesktop(result === "local_desktop");
    setFailed(result === "unavailable");
    setStarting(false);
  };

  if (localDesktop) return <LocalDesktopPanel />;
  return (
    <section role="alert" className={`mx-auto mt-4 max-w-lg rounded-tile border border-line bg-card p-4 text-left shadow-card ${className}`}>
      <p className="text-sm leading-relaxed text-ink-muted">{WORKSPACE_NOT_READY}</p>
      {failed ? <p className="mt-2 text-sm text-caution" role="status">Something went wrong. Please try again.</p> : null}
      <Button className="mt-3" variant="primary" pending={starting} onClick={() => void retry()}>Try again</Button>
    </section>
  );
}

export function AccessUnavailable() {
  return (
    <section role="status" className="mx-auto mt-6 max-w-lg rounded-tile border border-line bg-card p-5 text-center shadow-card">
      <h1 className="text-xl font-semibold">{WORKSPACE_NOT_READY}</h1>
      <p className="mt-2 text-sm leading-relaxed text-ink-muted">
        {NO_WORKSPACE_ADD_KEY}
      </p>
      <Link href="/settings" className="mt-4 inline-flex rounded-full bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-strong">
        Settings
      </Link>
    </section>
  );
}

export function DemoSpentNotice({ className = "" }: { className?: string }) {
  return (
    <p role="status" className={`rounded-chip bg-caution-soft px-3 py-2 text-sm leading-snug text-caution ${className}`}>
      {DEMO_USED_UP} <KeyHint />
    </p>
  );
}
