import type { WordCheckAnswer } from "@/shared/contracts";

interface CardAnswer {
  answer: WordCheckAnswer | null;
}

// The card to show after an answer is saved. A first answer moves to the next
// open card in order; correcting an answered card moves to the following card
// in order, or to the map when it was the last one. -1 means the map.
export function nextCardIndex(
  entries: readonly CardAnswer[],
  index: number,
  wasAnswered: boolean,
): number {
  if (wasAnswered) return index + 1 < entries.length ? index + 1 : -1;
  for (let next = index + 1; next < entries.length; next += 1) {
    if (entries[next].answer === null) return next;
  }
  return -1;
}
