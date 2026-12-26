"use client";

import { useMemo } from "react";
import { WordReason } from "@/components/word-reason";
import { unassistedMatches, type WritingRange } from "@/lib/expression-matches";
import { onlyChecked } from "@/shared/writing/checked-text";
import type { EdgeWord, Expression } from "@/shared/contracts";

export const EDGE_LINE_LABEL = "Try today";
export const EDGE_LINE_HELP =
  "Words you know but do not use on your own yet. A word becomes active after two uses in your own writing. Three at most each day.";

export function edgeChipText(word: EdgeWord, usedNow: boolean): string {
  const done = word.usedToday || usedNow;
  const progress = word.acceptedUses > 0 ? ` ${word.acceptedUses} of ${word.requiredUses}` : "";
  return `${word.text}${done ? " ✓" : ""}${progress}`;
}

// One quiet line under the writing field: the words to try today. A word is
// ticked when it is already used today, or when it stands in the text as the
// person's own words (a suggestion's words do not count). Nothing leaves the
// device: the match runs here.
export function EdgeWordsLine({
  words,
  text,
  assisted = [],
}: {
  words: EdgeWord[];
  text: string;
  assisted?: WritingRange[];
}) {
  const usedNow = useMemo(() => {
    const expressions: Expression[] = words.map((word) => ({ id: word.id, text: word.text, meaning: "", familiarity: "new" }));
    return new Set(unassistedMatches(onlyChecked(text), expressions, assisted).map((match) => match.expression.id));
  }, [words, text, assisted]);
  if (words.length === 0) return null;
  return (
    <div data-edge-words className="mt-2 flex min-w-0 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-muted">
      <span>{EDGE_LINE_LABEL}</span>
      <ul aria-label="Words to try today" className="flex flex-wrap items-center gap-1.5">
        {words.map((word) => {
          const done = word.usedToday || usedNow.has(word.id);
          return (
            <li
              key={word.id}
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${done ? "bg-success-soft text-success" : "bg-surface text-ink-muted"}`}
            >
              {edgeChipText(word, usedNow.has(word.id))}
            </li>
          );
        })}
      </ul>
      <WordReason reason={EDGE_LINE_HELP} label="What are these words?" className="-ml-1" />
    </div>
  );
}
