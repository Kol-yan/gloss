"use client";

import Link from "next/link";
import { useState } from "react";
import { buttonClasses } from "@/components/ui/button";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import { VerdictBadge } from "@/features/practice/feedback-panel";
import type { HistoryEntry, HistoryEntryKind, LearningWord, WordStatus, WordsQuery } from "@/shared/contracts";

export const STAGE_LABEL: Record<WordStatus, string> = {
  learning: "Learning",
  ready: "Ready to use",
  active: "Active",
  hidden: "Hidden",
};

const KIND_LABEL: Record<HistoryEntryKind, string> = {
  assisted_use: "Used with help",
  written_attempt: "Written attempt",
  spoken_attempt: "Spoken attempt",
  independent_writing: "Used on your own in real writing",
  independent_speaking: "Used on your own in speech",
};

// Active is reached only through independent use over time. The sentence keeps the rule readable without a score.
export const ACTIVE_RULE = "A word becomes active after you use it on your own twice, at least three days apart.";

function normalizedWords(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/gu, " ");
}

export function isMyWordsExample(example: string | null | undefined, expression: string): example is string {
  const text = example?.trim() ?? "";
  const target = normalizedWords(expression);
  return Boolean(text && target && !/_{2,}/.test(text) && /[.!?]["')\]]?\s*$/.test(text) &&
    ` ${normalizedWords(text)} `.includes(` ${target} `));
}

export function MyWordsExample({ example, expression }: { example?: string | null; expression: string }) {
  return isMyWordsExample(example, expression)
    ? <span className="italic">{example}</span>
    : "Not available yet.";
}

type StateFilter = WordStatus | "all";
type SortOrder = WordsQuery["sort"];

const FILTERS: { value: StateFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "learning", label: "Learning" },
  { value: "ready", label: "Ready" },
  { value: "active", label: "Active" },
  { value: "hidden", label: "Hidden" },
];

function entryNotes(entry: HistoryEntry): string[] {
  const notes: string[] = [];
  if (entry.cue === "hidden") notes.push("From memory");
  if (entry.hintUsed) notes.push("Hint used");
  if (entry.transcriptEdited) notes.push("Transcript edited");
  return notes;
}

export function ExpressionsScreen({
  items,
  search = "",
  status = "all",
  sort = "recent",
  isLoading = false,
  onSearch,
  onStatusChange,
  onSortChange,
}: {
  items: LearningWord[];
  search?: string;
  status?: StateFilter;
  sort?: SortOrder;
  isLoading?: boolean;
  onSearch?: (value: string) => void;
  onStatusChange?: (value: StateFilter) => void;
  onSortChange?: (value: SortOrder) => void;
}) {
  const [expanded, setExpanded] = useState<{ id: string; queryKey: string } | null>(null);
  const queryKey = JSON.stringify([search, status, sort]);

  const isFiltered = search.trim().length > 0 || status !== "all";
  const searchId = "my-words-search";
  const sortId = "my-words-sort";

  return (
    <main aria-busy={isLoading} className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-9">
      <header>
        <p className="eyebrow">Library</p>
        <h1 className="mt-1 text-3xl font-semibold leading-tight tracking-tight">My words</h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-ink-muted">
          Words you save and practice stay together here. Each one shows where it is on the way to active use.
        </p>
        <p className="mt-1 max-w-2xl text-sm leading-relaxed text-ink-muted">{ACTIVE_RULE}</p>
      </header>

      <section aria-label="Find and sort words" className="mt-5 grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={searchId} className="text-sm font-semibold">Search words</label>
          <input
            id={searchId}
            type="search"
            value={search}
            onChange={(event) => onSearch?.(event.target.value)}
            placeholder="Word or meaning"
            className="w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink placeholder:text-ink-muted outline-none focus:border-accent focus:ring-4 focus:ring-accent/15"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={sortId} className="text-sm font-semibold">Sort by</label>
          <select
            id={sortId}
            value={sort}
            onChange={(event) => onSortChange?.(event.target.value as SortOrder)}
            className="w-full min-w-0 rounded-field border border-line-strong bg-card px-3 py-2 text-base text-ink outline-none focus:border-accent focus:ring-4 focus:ring-accent/15"
          >
            <option value="recent">Recently added</option>
            <option value="alpha">A–Z</option>
            <option value="status">State</option>
          </select>
        </div>
      </section>

      <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div role="group" aria-label="Filter words by state" className="flex max-w-full gap-1 overflow-x-auto pb-1">
          {FILTERS.map((filter) => (
            <button
              key={filter.value}
              type="button"
              aria-pressed={status === filter.value}
              onClick={() => onStatusChange?.(filter.value)}
              className={`shrink-0 rounded-full px-3 py-1.5 text-sm font-medium transition-colors ${status === filter.value
                ? "bg-accent-soft text-accent-strong"
                : "text-ink-muted hover:bg-surface hover:text-ink"}`}
            >
              {filter.label}
            </button>
          ))}
        </div>
        <p aria-live="polite" className="shrink-0 text-sm text-ink-muted">
          {items.length} {items.length === 1 ? "word" : "words"}
        </p>
        {isLoading ? <p role="status" className="shrink-0 text-sm text-ink-muted">Updating your words…</p> : null}
      </div>

      {items.length === 0 ? (
        <section className="mt-3 border-t border-line py-8" aria-live="polite">
          {isFiltered ? (
            <>
              <h2 className="text-lg font-semibold">No matching words</h2>
              <p className="mt-1 text-sm text-ink-muted">Try another word or choose a different state.</p>
            </>
          ) : (
            <>
              <h2 className="text-lg font-semibold">No words yet</h2>
              <p className="mt-1 max-w-xl text-sm leading-relaxed text-ink-muted">
                Words you save and words you practice appear here. {ACTIVE_RULE}
              </p>
              <Link href="/editor" className={`${buttonClasses("primary")} mt-4`}>
                Open the editor
              </Link>
            </>
          )}
        </section>
      ) : (
        <ul aria-label="Your words" className="mt-3 divide-y divide-line border-y border-line">
          {items.map((item, index) => {
            const { expression } = item;
            const rowExpanded = expanded?.id === expression.id && expanded.queryKey === queryKey;
            const detailsId = `word-details-${index}`;
            const progress = Math.min(item.activeProgress.acceptedUses, item.activeProgress.requiredUses);
            return (
              <li key={expression.id} className="min-w-0">
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-2 py-3 sm:gap-4">
                  <div className="min-w-0">
                    <button
                      type="button"
                      aria-expanded={rowExpanded}
                      aria-controls={detailsId}
                      onClick={() => setExpanded(rowExpanded ? null : { id: expression.id, queryKey })}
                      className="flex w-full min-w-0 flex-col items-start gap-1 rounded-chip py-0.5 text-left sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                    >
                      <span className="min-w-0 [overflow-wrap:anywhere] text-lg font-semibold leading-snug">{expression.text}</span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">
                          {STAGE_LABEL[item.status]}
                        </span>
                        <span aria-hidden="true" className="inline-flex items-center gap-1 text-xs font-semibold text-ink-muted">
                          <span className={`inline-block transition-transform ${rowExpanded ? "rotate-180" : ""}`}>▾</span>
                          Details
                        </span>
                      </span>
                    </button>
                    <div className="mt-1.5 flex min-w-0 items-center gap-3">
                      <p className="shrink-0 text-xs text-ink-muted">
                        Used on your own: <span className="font-semibold text-ink">{progress} of {item.activeProgress.requiredUses}</span>
                      </p>
                      <span
                        role="progressbar"
                        aria-label={`${expression.text} progress to active use`}
                        aria-valuemin={0}
                        aria-valuemax={item.activeProgress.requiredUses}
                        aria-valuenow={progress}
                        className="h-1.5 min-w-8 flex-1 overflow-hidden rounded-full bg-line/60"
                      >
                        <span
                          className="block h-full rounded-full bg-accent transition-[width]"
                          style={{ width: `${(progress / item.activeProgress.requiredUses) * 100}%` }}
                        />
                      </span>
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-col items-end gap-1">
                    <VocabularyPronunciation text={expression.text} ipa={expression.ipa} />
                  </div>
                </div>

                {rowExpanded ? (
                  <div id={detailsId} className="grid min-w-0 gap-x-8 gap-y-4 pb-4 pl-1 sm:grid-cols-2">
                    <Detail label="Definition" aside={<WordReason reason={item.reason} />}>{expression.meaning || "Not available yet."}</Detail>
                    <TranslationDetail translation={item.translation} />
                    <div className="min-w-0 sm:col-span-2">
                      <Detail label="Example">
                        <MyWordsExample example={item.example} expression={expression.text} />
                      </Detail>
                    </div>
                    {item.details ? <WordDetails details={item.details} /> : null}
                    {item.nextPracticeLabel ? (
                      <p className="text-sm text-ink-muted sm:col-span-2">
                        Next practice: <span className="font-medium text-ink">{item.nextPracticeLabel}</span>
                      </p>
                    ) : null}
                    {item.entries.length > 0 ? (
                      <ul className="divide-y divide-line text-sm sm:col-span-2" aria-label={`${expression.text} practice history`}>
                        {item.entries.map((entry, entryIndex) => {
                          const notes = entryNotes(entry);
                          return (
                            <li key={entryIndex} className="flex min-h-10 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                              <span className="min-w-0 font-medium">{KIND_LABEL[entry.kind]}</span>
                              {entry.verdict && entry.verdict !== "unavailable" ? <VerdictBadge verdict={entry.verdict} /> : null}
                              {notes.length > 0 ? <span className="text-xs text-ink-muted">{notes.join(" · ")}</span> : null}
                              <span className="shrink-0 text-xs text-ink-muted">{entry.dayLabel}</span>
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                    {item.status !== "hidden" && item.due ? (
                      <div className="sm:col-span-2">
                        <Link
                          href={item.expressionId ? `/practice?expression=${encodeURIComponent(item.expressionId)}` : "/practice"}
                          className={buttonClasses("soft", "sm")}
                        >
                          Practice now
                        </Link>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </main>
  );
}

function Detail({ label, aside, children }: { label: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-ink-muted">{label}</h3>
        {aside}
      </div>
      <p className="mt-1 min-w-0 [overflow-wrap:anywhere] text-sm leading-relaxed">{children}</p>
    </div>
  );
}

export function TranslationDetail({ translation }: { translation?: string | null }) {
  return translation?.trim() ? <Detail label="Translation">{translation}</Detail> : null;
}

export function WordDetails({ details }: { details: NonNullable<LearningWord["details"]> }) {
  const partOfSpeech = details.partOfSpeech?.trim() ? details.partOfSpeech.trim() : null;
  const origin = details.origin?.trim() ? details.origin.trim() : null;
  const morphology = details.morphology?.trim() ? details.morphology.trim() : null;
  const collocations = details.collocations.map((phrase) => phrase.trim()).filter(Boolean);
  if (!partOfSpeech && !origin && !morphology && collocations.length === 0) return null;
  return (
    <>
      {partOfSpeech ? <Detail label="Part of speech">{partOfSpeech}</Detail> : null}
      {origin ? <Detail label="Origin">{origin}</Detail> : null}
      {morphology ? <Detail label="Word structure">{morphology}</Detail> : null}
      {collocations.length > 0 ? (
        <div className="min-w-0 sm:col-span-2">
          <h3 className="text-xs font-bold uppercase tracking-wide text-ink-muted">Common phrases</h3>
          <ul className="mt-1 flex flex-wrap gap-2">
            {collocations.map((phrase) => (
              <li key={phrase} className="rounded-full bg-surface px-2.5 py-1 text-sm text-ink">
                {phrase}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
