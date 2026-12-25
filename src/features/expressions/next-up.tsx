import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import { sanitizeIpa } from "@/lib/pronunciation";
import type { NextUpList } from "@/shared/contracts";
import { OwnUseProgress, WORD_ROW_PHONE, WordMeaning } from "./word-row";

// Shown behind the "?" next to the heading, never open on the page.
export const NEXT_UP_EXPLANATION =
  "Picked by four things: how common the word is, how often it fits what you write and say, your progress, and whether you understand it but do not use it yet.";
export const NEXT_UP_HELP_LABEL = "How are these words picked?";

export function newTodayText(newLeft: number, limit = 3): string | null {
  if (newLeft <= 0) return null;
  return newLeft >= limit ? `${newLeft} new today` : `${newLeft} new left today`;
}

// A round of exactly the listed words; the practice page reads the same list.
export function practiceWordsHref(ids: readonly string[]): string {
  return `/practice?expressions=${ids.map(encodeURIComponent).join(",")}`;
}

// The short list of words to work on next, each with its meaning and one
// reason, and the way into practice. The count links down to the full list.
export function NextUp({ nextUp, totalWords, listId }: { nextUp: NextUpList; totalWords: number; listId: string }) {
  if (nextUp.words.length === 0) return null;
  const chip = newTodayText(nextUp.newLeft);
  return (
    <section aria-label="Next up" className="rounded-card border border-line bg-card px-4 py-3 sm:px-5">
      <div className="flex items-center gap-1">
        <h2 className="text-xl font-semibold leading-tight">Next up</h2>
        <WordReason reason={NEXT_UP_EXPLANATION} label={NEXT_UP_HELP_LABEL} />
        <span className="flex-1" />
        {chip ? <span className="rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">{chip}</span> : null}
      </div>
      <ul aria-label="Words to learn next" className="divide-y divide-line">
        {nextUp.words.map((word) => (
          <li key={word.id} className="min-w-0 py-3">
            <div className="grid min-w-0 grid-cols-[fit-content(62%)_minmax(0,1fr)_2.5rem] items-center gap-x-2 sm:grid-cols-[minmax(0,1fr)_13rem] sm:gap-x-4">
              <div className="contents min-w-0 sm:col-start-1 sm:row-start-1 sm:block">
                <p className={`row-start-1 min-w-0 [overflow-wrap:anywhere] text-lg font-semibold leading-snug ${sanitizeIpa(word.ipa, word.text) ? "col-start-1" : "col-span-2 col-start-1"}`}>{word.text}</p>
                <WordMeaning meaning={word.meaning} className="col-span-2 col-start-1 row-start-2" />
              </div>
              <div className="contents min-w-0 sm:col-start-2 sm:row-start-1 sm:block">
                <VocabularyPronunciation text={word.text} ipa={word.ipa} allowPhrase column phoneClasses={WORD_ROW_PHONE} />
              </div>
            </div>
            <p className="mt-1 text-sm text-ink-muted">{word.reason}</p>
            <OwnUseProgress word={word.text} progress={word.activeProgress} className="mt-1.5" />
          </li>
        ))}
      </ul>
      <div className="flex flex-col-reverse gap-3 border-t border-line pb-1 pt-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <a href={`#${listId}`} className="text-center text-sm text-ink-muted underline-offset-2 hover:text-ink hover:underline">
          All words ({totalWords})
        </a>
        <Link href={practiceWordsHref(nextUp.words.map((word) => word.id))} className={buttonClasses("primary", "sm")}>
          {nextUp.words.length === 1 ? "Practice this word" : "Practice these words"}
        </Link>
      </div>
    </section>
  );
}
