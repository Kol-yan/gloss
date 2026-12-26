import { useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import { WordReason } from "@/components/word-reason";
import type { GrammarPoint } from "@/shared/contracts";

export type WordsTab = "words" | "grammar";

export const GRAMMAR_STAGE_LABEL: Record<GrammarPoint["status"], string> = {
  learning: "Learning",
  active: "Active",
};

export const NOT_FOR_ME_HELP = "Hides this point. It returns if the mistake comes back three more times.";

// "Words" and "Grammar" side by side, like the filters below them.
export function WordsTabs({ tab, onTabChange }: { tab: WordsTab; onTabChange?: (tab: WordsTab) => void }) {
  const tabsRef = useRef<HTMLDivElement>(null);
  const tabs: { value: WordsTab; label: string }[] = [
    { value: "words", label: "Words" },
    { value: "grammar", label: "Grammar" },
  ];
  return (
    <div ref={tabsRef} role="tablist" aria-label="My words" className="mt-4 flex gap-1 border-b border-line">
      {tabs.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          id={`my-words-tab-${item.value}`}
          aria-selected={tab === item.value}
          aria-controls="my-words-panel"
          tabIndex={tab === item.value ? 0 : -1}
          data-tab={item.value}
          onClick={() => onTabChange?.(item.value)}
          onKeyDown={(event: ReactKeyboardEvent<HTMLButtonElement>) => {
            if (!onTabChange || !["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const current = tabs.findIndex(({ value }) => value === item.value);
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
              : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
            const nextTab = tabs[next].value;
            onTabChange(nextTab);
            tabsRef.current?.querySelector<HTMLButtonElement>(`[data-tab="${nextTab}"]`)?.focus();
          }}
          className={`-mb-px border-b-2 px-3 py-2 text-sm font-semibold transition-colors ${tab === item.value
            ? "border-accent text-ink"
            : "border-transparent text-ink-muted hover:text-ink"}`}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

// Grammar points with the same row as a word: name, state, one rule line and
// the progress toward active use.
export function GrammarPoints({
  points,
  onNotForMe,
}: {
  points: GrammarPoint[];
  onNotForMe?: (point: GrammarPoint) => void;
}) {
  if (points.length === 0) {
    return (
      <section className="pb-8" aria-live="polite">
        <h2 className="text-lg font-semibold">No grammar points yet</h2>
        <p className="mt-1 max-w-xl text-sm leading-relaxed text-ink-muted">
          A point appears when you accept the same fix three times in two weeks.
        </p>
      </section>
    );
  }
  return (
    <ul aria-label="Your grammar points" className="divide-y divide-line">
      {points.map((point) => (
        <li key={point.id} className="min-w-0 py-3 first:pt-0">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="[overflow-wrap:anywhere] text-lg font-semibold leading-snug">{point.title}</span>
            <span className="flex-1" />
            <span className="rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">
              {GRAMMAR_STAGE_LABEL[point.status]}
            </span>
          </div>
          <p className="mt-1 text-sm text-ink">{point.ruleLine}</p>
          <div className="mt-1.5 flex min-w-0 items-center gap-3">
            <p className="shrink-0 text-xs text-ink-muted">
              Correct on your own: <span className="font-semibold text-ink">{point.correct} of {point.required}</span>
            </p>
            <span
              role="progressbar"
              aria-label={`${point.title} progress to active`}
              aria-valuemin={0}
              aria-valuemax={point.required}
              aria-valuenow={point.correct}
              className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-line/60"
            >
              <span className="block h-full rounded-full bg-accent" style={{ width: `${(point.correct / point.required) * 100}%` }} />
            </span>
            <span className="flex shrink-0 items-center">
              <Button size="sm" variant="quiet" onClick={() => onNotForMe?.(point)}>Not for me</Button>
              <WordReason reason={NOT_FOR_ME_HELP} label="What does Not for me do?" />
            </span>
          </div>
        </li>
      ))}
    </ul>
  );
}
