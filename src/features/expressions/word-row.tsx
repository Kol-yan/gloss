// The parts a word row shares between Next up and the full list.
import type { LearningWordProgress } from "@/shared/contracts";

// Where the transcription and the round button sit in a phone row: next to the
// word and at the right edge, beside the word and its meaning.
export const WORD_ROW_PHONE = {
  ipa: "col-start-2 row-start-1",
  button: "col-start-3 row-span-2 row-start-1",
} as const;

// The meaning under the word. Two lines at most; Details has the whole text.
export function WordMeaning({ meaning, className = "" }: { meaning?: string | null; className?: string }) {
  const text = meaning?.trim();
  return text ? <p className={`line-clamp-2 min-w-0 text-sm leading-snug text-ink ${className}`}>{text}</p> : null;
}

// Only a word with a counted use has a line: an empty bar on every new word
// says nothing.
export function OwnUseProgress({ word, progress, className = "" }: { word: string; progress: LearningWordProgress; className?: string }) {
  const used = Math.min(progress.acceptedUses, progress.requiredUses);
  if (used <= 0) return null;
  return (
    <div className={`flex min-w-0 items-center gap-3 ${className}`}>
      <p className="shrink-0 text-xs text-ink-muted">
        Used on your own: <span className="font-semibold text-ink">{used} of {progress.requiredUses}</span>
      </p>
      <span
        role="progressbar"
        aria-label={`${word} progress to active use`}
        aria-valuemin={0}
        aria-valuemax={progress.requiredUses}
        aria-valuenow={used}
        className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-line/60"
      >
        <span className="block h-full rounded-full bg-accent transition-[width]" style={{ width: `${(used / progress.requiredUses) * 100}%` }} />
      </span>
    </div>
  );
}
