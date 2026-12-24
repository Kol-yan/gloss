"use client";

import { useEffect, useState } from "react";
import { getAccessSnapshot } from "@/features/api/access-store";
import { useAccess } from "@/features/api/use-access";
import type { AiUsageView } from "@/shared/ai-settings";

function monthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) return "This month";
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  return date.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

export function UsageSettings() {
  const { session, sessionRevision } = useAccess();
  const learnerId = session?.learner.id;
  return learnerId ? <UsageControl key={sessionRevision} learnerId={learnerId} sessionRevision={sessionRevision} /> : null;
}

function UsageControl({ learnerId, sessionRevision }: { learnerId: string; sessionRevision: number }) {
  const [view, setView] = useState<AiUsageView | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const response = await fetch("/api/ai-settings/usage", {
          credentials: "same-origin",
          cache: "no-store",
          headers: { "x-gloss-learner": learnerId },
        });
        if (!response.ok) return;
        const data = (await response.json()) as AiUsageView;
        // A slower answer for a previous learner must never land here.
        if (!active || getAccessSnapshot().sessionRevision !== sessionRevision) return;
        setView(data);
      } catch {
        // The section stays hidden when usage cannot be read.
      }
    })();
    return () => {
      active = false;
    };
  }, [learnerId, sessionRevision]);

  return view ? <UsageSummaryView view={view} /> : null;
}

export function UsageSummaryView({ view }: { view: AiUsageView }) {
  const requests = view.rows.reduce((sum, row) => sum + row.requests, 0);
  const memory = view.answeredFromMemory;

  return (
    <section
      aria-labelledby="usage-title"
      className="mx-auto flex w-full max-w-xl flex-col gap-3 rounded-card border border-line bg-card p-5 shadow-card sm:p-7"
    >
      <h2 id="usage-title" className="text-xl font-semibold tracking-tight">
        Usage
      </h2>
      <p className="text-sm text-ink-muted">{monthLabel(view.month)}</p>
      <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
        <span className="tabular-nums">
          {requests.toLocaleString("en-US")} {requests === 1 ? "request" : "requests"}
        </span>
        {memory !== undefined ? (
          <span>
            Answered from memory{" "}
            <span className="ml-0.5 whitespace-nowrap tabular-nums">
              {memory.toLocaleString("en-US")} {memory === 1 ? "sentence" : "sentences"}
            </span>
          </span>
        ) : null}
      </p>
    </section>
  );
}
