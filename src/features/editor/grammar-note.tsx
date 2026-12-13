"use client";

import { Button } from "@/components/ui/button";
import { WordReason } from "@/components/word-reason";

export const GRAMMAR_NOTE_TEXT = "Third time in two weeks. Added to practice.";
export const GRAMMAR_NOTE_HELP =
  "You accepted this same fix three times in 14 days, so it is now a short rewrite task in Practice. Not for me hides it.";

// One quiet line after the third accepted correction of the same kind.
export function GrammarNote({ onNotForMe }: { onNotForMe: () => void }) {
  return (
    <div data-grammar-note className="mx-3 mb-2 flex items-center gap-1 border-t border-line pt-2 text-sm text-ink-muted">
      <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-accent" />
      <span className="ml-1">{GRAMMAR_NOTE_TEXT}</span>
      <WordReason reason={GRAMMAR_NOTE_HELP} label="Why was this added?" />
      <span className="flex-1" />
      <Button size="sm" variant="quiet" onClick={onNotForMe}>Not for me</Button>
    </div>
  );
}
