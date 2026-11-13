import Link from "next/link";
import { buttonClasses } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { VerdictBadge } from "@/features/practice/feedback-panel";
import type { HistoryEntry, HistoryEntryKind, LearningWord } from "@/shared/contracts";

export const STAGE_LABEL: Record<LearningWord["status"], string> = {
  learning: "Learning",
  ready: "Ready to use",
  active: "In use",
  hidden: "Hidden",
};

const KIND_LABEL: Record<HistoryEntryKind, string> = {
  assisted_use: "Used with help",
  written_attempt: "Written attempt",
  spoken_attempt: "Spoken attempt",
  independent_writing: "Used on your own in real writing",
  independent_speaking: "Used on your own in speech",
};

// Active is reached only through independent use over time. The line says how
// far the word has come; the sentence keeps the rule readable without a score.
export const ACTIVE_RULE = "A word becomes active after you use it on your own twice, at least three days apart.";

// Small facts about how an attempt went. They are never scores.
function entryNotes(entry: HistoryEntry): string[] {
  const notes: string[] = [];
  if (entry.cue === "hidden") notes.push("From memory");
  if (entry.hintUsed) notes.push("Hint used");
  if (entry.transcriptEdited) notes.push("Transcript edited");
  return notes;
}

// Saved expressions and practice words in one list. No percentages or levels:
// only where the word is on its path and what the learner did with it.
export function ExpressionsScreen({ items }: { items: LearningWord[] }) {
  if (items.length === 0) {
    return (
      <EmptyState
        eyebrow="My words"
        title="No words yet"
        action={
          <Link href="/editor" className={buttonClasses("primary")}>
            Open the editor
          </Link>
        }
      >
        Words you save and words you practice appear here, with the stage of each one. {ACTIVE_RULE}
      </EmptyState>
    );
  }

  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-4">
      <p className="eyebrow">History</p>
      <h1 className="mt-1 text-3xl font-semibold leading-tight tracking-tight">My words</h1>
      <p className="mt-2 text-sm leading-snug text-ink-muted">{ACTIVE_RULE}</p>
      <ul className="mt-4 flex flex-col gap-3">
        {items.map((item) => {
          const { expression } = item;
          return (
            <li key={expression.id}>
              <section
                aria-labelledby={`expr-${expression.id}`}
                className="rounded-tile border border-line bg-card px-4 py-3 shadow-card"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 id={`expr-${expression.id}`} className="text-xl font-semibold leading-tight [overflow-wrap:anywhere]">
                      {expression.text}
                    </h2>
                    <VocabularyPronunciation text={expression.text} ipa={expression.ipa} />
                    <p className="text-sm leading-snug text-ink-muted">{expression.meaning}</p>
                    <p className="mt-1 text-sm text-ink-muted">
                      Stage: <span className="font-semibold text-ink">{STAGE_LABEL[item.status]}</span>
                    </p>
                    <p className="mt-1 text-sm text-ink-muted">
                      Used on your own:{" "}
                      <span className="font-semibold text-ink">
                        {item.activeProgress.acceptedUses} of {item.activeProgress.requiredUses}
                      </span>
                    </p>
                  </div>
                  {item.due ? (
                    <Link
                      href={
                        item.expressionId
                          ? `/practice?expression=${encodeURIComponent(item.expressionId)}`
                          : "/practice"
                      }
                      className={buttonClasses("soft", "sm", "shrink-0")}
                    >
                      Practice now
                    </Link>
                  ) : null}
                </div>

                <ul className="mt-2 divide-y divide-line">
                  {item.entries.map((entry, index) => {
                    const notes = entryNotes(entry);
                    return (
                      <li key={index} className="flex min-h-11 items-center justify-between gap-3 py-1.5">
                        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-base font-medium">{KIND_LABEL[entry.kind]}</span>
                          {entry.verdict && entry.verdict !== "unavailable" ? <VerdictBadge verdict={entry.verdict} /> : null}
                          {notes.length > 0 ? <span className="text-xs text-ink-muted">{notes.join(" · ")}</span> : null}
                        </div>
                        <span className="shrink-0 text-sm text-ink-muted">{entry.dayLabel}</span>
                      </li>
                    );
                  })}
                </ul>

                {item.nextPracticeLabel ? (
                  <p className="mt-2 border-t border-line pt-2 text-sm font-semibold">
                    Next practice: <span className="font-normal text-ink-muted">{item.nextPracticeLabel}</span>
                  </p>
                ) : null}
              </section>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
