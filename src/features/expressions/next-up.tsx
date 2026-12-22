import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import type { NextUpLabel, NextUpList } from "@/shared/contracts";

// Shown behind the "?" next to the heading, never open on the page.
export const NEXT_UP_EXPLANATION =
  "Picked by four things: how common the word is, how often it fits what you write and say, your progress, and whether you understand it but do not use it yet.";
export const NEXT_UP_HELP_LABEL = "How are these words picked?";

export const NEXT_UP_CHIP: Record<NextUpLabel, string> = {
  not_used_yet: "Not used yet",
  your_writing: "Your writing",
  in_progress: "In progress",
  common: "Common",
  useful: "Useful",
};

export function newTodayText(newLeft: number, limit = 3): string | null {
  if (newLeft <= 0) return null;
  return newLeft >= limit ? `${newLeft} new today` : `${newLeft} new left today`;
}

// The short list of words to work on next, each with one reason. It sits above
// the full list; the count links down to it.
export function NextUp({ nextUp, totalWords, listId }: { nextUp: NextUpList; totalWords: number; listId: string }) {
  if (nextUp.words.length === 0) return null;
  const chip = newTodayText(nextUp.newLeft);
  return (
    <section aria-label="Next up" className="mt-6 rounded-card border border-line bg-card px-4 py-3 sm:px-5">
      <div className="flex items-center gap-1">
        <h2 className="text-xl font-semibold leading-tight">Next up</h2>
        <WordReason reason={NEXT_UP_EXPLANATION} label={NEXT_UP_HELP_LABEL} />
        <span className="flex-1" />
        {chip ? <span className="rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">{chip}</span> : null}
      </div>
      <ul aria-label="Words to learn next" className="divide-y divide-line">
        {nextUp.words.map((word) => {
          const progress = Math.min(word.activeProgress.acceptedUses, word.activeProgress.requiredUses);
          return (
            <li key={word.id} className="min-w-0 py-3">
              <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 sm:grid-cols-[minmax(0,1fr)_7rem_13rem]">
                <span className="min-w-0 [overflow-wrap:anywhere] text-lg font-semibold leading-snug">{word.text}</span>
                <span className="justify-self-start rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">
                  {NEXT_UP_CHIP[word.label]}
                </span>
                <div className="col-span-2 min-w-0 sm:col-span-1">
                  <VocabularyPronunciation text={word.text} ipa={word.ipa} allowPhrase column />
                </div>
              </div>
              <p className="mt-1 text-sm text-ink">{word.reason}</p>
              <div className="mt-1.5 flex min-w-0 items-center gap-3">
                <p className="shrink-0 text-xs text-ink-muted">
                  Used on your own: <span className="font-semibold text-ink">{progress} of {word.activeProgress.requiredUses}</span>
                </p>
                <span
                  role="progressbar"
                  aria-label={`${word.text} progress to active use`}
                  aria-valuemin={0}
                  aria-valuemax={word.activeProgress.requiredUses}
                  aria-valuenow={progress}
                  className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-line/60"
                >
                  <span
                    className="block h-full rounded-full bg-accent"
                    style={{ width: `${(progress / word.activeProgress.requiredUses) * 100}%` }}
                  />
                </span>
              </div>
            </li>
          );
        })}
      </ul>
      <a href={`#${listId}`} className="mt-1 inline-block text-sm text-ink-muted underline-offset-2 hover:text-ink hover:underline">
        All words ({totalWords})
      </a>
    </section>
  );
}
