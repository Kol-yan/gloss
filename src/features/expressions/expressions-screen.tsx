"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState } from "react";
import { buttonClasses } from "@/components/ui/button";
import { VocabularyPronunciation } from "@/components/vocabulary-pronunciation";
import { WordReason } from "@/components/word-reason";
import { CheckIcon, CrossIcon, DashIcon, TildeIcon } from "@/components/ui/icons";
import type { GrammarPoint, HistoryEntry, HistoryEntryKind, LearningWord, NextUpList, Verdict, WordStatus, WordsQuery } from "@/shared/contracts";
import { GrammarPoints, WordsTabs, type WordsTab } from "./grammar-points";
import { NextUp } from "./next-up";

export const STAGE_LABEL: Record<WordStatus, string> = {
  learning: "Learning",
  ready: "Ready to use",
  active: "Active",
  hidden: "Hidden",
};

// Verdicts differ by glyph and wording as well as colour. "Couldn't check" is
// neutral: when the model fails, that is never presented as the learner's miss.
const VERDICT_LABEL: Record<Verdict, string> = {
  used_well: "Used well",
  almost: "Almost",
  not_yet: "Not yet",
  unavailable: "Couldn't check",
};

const VERDICT_STYLE: Record<Verdict, { className: string; Icon: typeof CheckIcon }> = {
  used_well: { className: "bg-success-soft text-success", Icon: CheckIcon },
  almost: { className: "bg-caution-soft text-caution", Icon: TildeIcon },
  not_yet: { className: "bg-error-soft text-error", Icon: CrossIcon },
  unavailable: { className: "bg-neutral-soft text-neutral", Icon: DashIcon },
};

function VerdictBadge({ verdict }: { verdict: Verdict }) {
  const { className, Icon } = VERDICT_STYLE[verdict];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-bold ${className}`}>
      <Icon size={16} />
      {VERDICT_LABEL[verdict]}
    </span>
  );
}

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

// Renders nothing when the example is missing or unusable: the screen shows
// no block at all instead of an "empty" placeholder.
export function MyWordsExample({ example, expression }: { example?: string | null; expression: string }) {
  return isMyWordsExample(example, expression) ? <span className="italic">{example}</span> : null;
}

// Only the bands that tell something are shown: a label on every common word
// would say nothing.
export const FREQUENCY_LABEL = {
  uncommon: "Uncommon",
  rare: "Rare",
} as const;

export function frequencyLabel(frequency: LearningWord["frequency"]): string | null {
  return frequency === "uncommon" || frequency === "rare" ? FREQUENCY_LABEL[frequency] : null;
}

// How long a move notice stays; hover or focus keeps it open.
export const MOVE_NOTICE_MS = 6000;
export const MOVE_FAILURE_NOTICE_MS = 10000;

export type MoveNotice = {
  id: number;
  text: string;
  failed?: boolean;
  undo?: () => void;
  retry?: () => void;
};

// Moves offered for one word; an active word is earned and has none.
export type WordMove = { status: "learning" | "ready" | "hidden"; label: string };
export function wordMoves(status: WordStatus): WordMove[] {
  if (status === "learning") return [
    { status: "ready", label: "Mark as known" },
    { status: "hidden", label: "Hide" },
  ];
  if (status === "ready") return [
    { status: "learning", label: "Move back to learning" },
    { status: "hidden", label: "Hide" },
  ];
  if (status === "hidden") return [{ status: "learning", label: "Move back to learning" }];
  return [];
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
  nextUp,
  search = "",
  status = "all",
  sort = "recent",
  isLoading = false,
  onSearch,
  onStatusChange,
  onSortChange,
  onMove,
  notice,
  onDismissNotice,
  tab = "words",
  onTabChange,
  grammarPoints,
  onGrammarNotForMe,
}: {
  items: LearningWord[];
  nextUp?: NextUpList;
  search?: string;
  status?: StateFilter;
  sort?: SortOrder;
  isLoading?: boolean;
  onSearch?: (value: string) => void;
  onStatusChange?: (value: StateFilter) => void;
  onSortChange?: (value: SortOrder) => void;
  onMove?: (item: LearningWord, status: WordMove["status"]) => void;
  notice?: MoveNotice | null;
  onDismissNotice?: () => void;
  // The Grammar tab shows up once the page can load grammar points.
  tab?: WordsTab;
  onTabChange?: (tab: WordsTab) => void;
  grammarPoints?: GrammarPoint[];
  onGrammarNotForMe?: (point: GrammarPoint) => void;
}) {
  const [expanded, setExpanded] = useState<{ id: string; queryKey: string } | null>(null);
  const queryKey = JSON.stringify([search, status, sort]);

  const isFiltered = search.trim().length > 0 || status !== "all";
  const metaId = useId();
  const searchId = "my-words-search";
  const sortId = "my-words-sort";
  const listId = "my-words-list";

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

      {onTabChange ? <WordsTabs tab={tab} onTabChange={onTabChange} /> : null}

      {onTabChange && tab === "grammar" ? (
        <div id="my-words-panel" role="tabpanel" aria-labelledby="my-words-tab-grammar">
          <GrammarPoints points={grammarPoints ?? []} onNotForMe={onGrammarNotForMe} />
        </div>
      ) : (
      <div id="my-words-panel" role={onTabChange ? "tabpanel" : undefined} aria-labelledby={onTabChange ? "my-words-tab-words" : undefined}>
      {nextUp && !isFiltered ? <NextUp nextUp={nextUp} totalWords={items.length} listId={listId} /> : null}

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
        <ul id={listId} aria-label="Your words" className="mt-3 divide-y divide-line border-y border-line">
          {items.map((item, index) => {
            const { expression } = item;
            const rowExpanded = expanded?.id === expression.id && expanded.queryKey === queryKey;
            const detailsId = `word-details-${index}`;
            const progress = Math.min(item.activeProgress.acceptedUses, item.activeProgress.requiredUses);
            const toggle = () => setExpanded(rowExpanded ? null : { id: expression.id, queryKey });
            return (
              <li key={expression.id} className="min-w-0">
                {/* Fixed tracks, so state, Details, transcription and Listen sit in the same place in every row. */}
                <div className="grid min-w-0 grid-cols-1 items-center gap-x-4 gap-y-1.5 py-3 sm:grid-cols-[minmax(0,1fr)_12rem_13rem]">
                  <div className="flex min-w-0 items-center gap-x-1">
                    <button
                      type="button"
                      aria-expanded={rowExpanded}
                      aria-controls={detailsId}
                      aria-describedby={`${metaId}-${index}`}
                      onClick={toggle}
                      className="min-w-0 rounded-chip py-0.5 text-left"
                    >
                      <span className="[overflow-wrap:anywhere] text-lg font-semibold leading-snug">{expression.text}</span>
                    </button>
                    <WordReason reason={item.reason} className="shrink-0" />
                  </div>
                  <div className="order-2 min-w-0 sm:order-none sm:col-start-3 sm:row-start-1">
                    <VocabularyPronunciation text={expression.text} ipa={expression.ipa} allowPhrase column />
                  </div>
                  <div
                    id={`${metaId}-${index}`}
                    onClick={toggle}
                    className="order-3 grid min-w-0 cursor-pointer grid-cols-[7.5rem_4.5rem] items-center rounded-chip text-left sm:order-none sm:col-start-2 sm:row-start-1"
                  >
                    <span className="flex flex-col items-start gap-0.5">
                      <span className="rounded-full bg-surface px-2.5 py-1 text-xs font-semibold text-ink-muted">
                        {STAGE_LABEL[item.status]}
                      </span>
                      {frequencyLabel(item.frequency) ? (
                        <span className="px-2.5 text-xs text-ink-muted">{frequencyLabel(item.frequency)}</span>
                      ) : null}
                    </span>
                    <span aria-hidden="true" className="inline-flex items-center gap-1 text-xs font-semibold text-ink-muted">
                      <span className={`inline-block transition-transform ${rowExpanded ? "rotate-180" : ""}`}>▾</span>
                      Details
                    </span>
                  </div>
                  <div className="order-4 flex min-w-0 items-center gap-3 sm:order-none sm:col-span-2 sm:col-start-1 sm:row-start-2">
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

                {rowExpanded ? <WordRowDetails item={item} id={detailsId} onMove={onMove} /> : null}
              </li>
            );
          })}
        </ul>
      )}
      </div>
      )}
      {notice ? <MoveToast key={notice.id} notice={notice} onDismiss={() => onDismissNotice?.()} /> : null}
    </main>
  );
}

// The notice after a move. It leaves by itself after a few seconds and stays
// while the pointer is over it or focus is inside it.
function MoveToast({ notice, onDismiss }: { notice: MoveNotice; onDismiss: () => void }) {
  const [held, setHeld] = useState(0);
  const holding = held > 0;
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; });
  useEffect(() => {
    if (holding) return;
    const timer = window.setTimeout(() => dismiss.current(), notice.failed ? MOVE_FAILURE_NOTICE_MS : MOVE_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [holding, notice.failed]);
  const hold = () => setHeld((value) => value + 1);
  const release = () => setHeld((value) => Math.max(0, value - 1));
  return (
    <div
      role="status"
      onMouseEnter={hold}
      onMouseLeave={release}
      onFocus={hold}
      onBlur={release}
      className="fixed inset-x-4 bottom-4 z-40 mx-auto flex max-w-md items-center justify-between gap-3 rounded-card border border-line bg-card px-4 py-3 text-sm shadow-card"
    >
      <span>{notice.text}</span>
      <span className="flex shrink-0 items-center gap-1">
        {notice.undo ? <button type="button" onClick={notice.undo} className={buttonClasses("soft", "sm")}>Undo</button> : null}
        {notice.retry ? <button type="button" onClick={notice.retry} className={buttonClasses("soft", "sm")}>Try again</button> : null}
        <button type="button" aria-label="Dismiss" onClick={onDismiss} className={buttonClasses("quiet", "sm")}>×</button>
      </span>
    </div>
  );
}

// The opened part of a My words row. Blocks without content are left out, so
// the row never shows an empty field.
export function WordRowDetails({
  item,
  id,
  onMove,
}: {
  item: LearningWord;
  id: string;
  onMove?: (item: LearningWord, status: WordMove["status"]) => void;
}) {
  const { expression } = item;
  const moves = wordMoves(item.status);
  const showExample = isMyWordsExample(item.example, expression.text);
  return (
    <div id={id} className="grid min-w-0 gap-x-8 gap-y-4 pb-4 pl-1 sm:grid-cols-2">
        {expression.meaning.trim() ? <Detail label="Definition">{expression.meaning}</Detail> : null}
        <TranslationDetail translation={item.translation} />
        {showExample ? (
          <div className="min-w-0 sm:col-span-2">
            <Detail label="Example">
              <MyWordsExample example={item.example} expression={expression.text} />
            </Detail>
          </div>
        ) : null}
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
        {(item.status !== "hidden" && item.due) || moves.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 sm:col-span-2" role="group" aria-label={`${expression.text} actions`}>
            {item.status !== "hidden" && item.due ? (
              <Link
                href={item.expressionId ? `/practice?expression=${encodeURIComponent(item.expressionId)}` : "/practice"}
                className={buttonClasses("soft", "sm")}
              >
                Practice now
              </Link>
            ) : null}
            {moves.map((move) => (
              <button
                key={move.status}
                type="button"
                onClick={() => onMove?.(item, move.status)}
                className={buttonClasses("secondary", "sm")}
              >
                {move.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
  );
}

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <h3 className="text-xs font-bold uppercase tracking-wide text-ink-muted">{label}</h3>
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
