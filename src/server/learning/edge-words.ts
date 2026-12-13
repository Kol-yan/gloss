// "Edge" words for the quiet line under the writing field: words the learner
// is close to using on their own. They come from today's stored list, so there
// are at most three a day and the line does not change while they write. No
// model is involved.
import { MAX_EDGE_WORDS, type EdgeWordsResponse } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb } from "../db";
import type { ServerDeps } from "../deps";
import { normalizeWord } from "./priority/intake";
import { REAL_USES_TO_ACTIVE } from "./priority/settings";
import { wordsOfTheDay } from "./today";
import { acceptedUsesByWord } from "./words";

export function edgeWords(learner: Learner, deps: ServerDeps = {}): EdgeWordsResponse {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const today = wordsOfTheDay(learner, { ...deps, db, now });
  const wanted = new Set(today.words.map((word) => normalizeWord(word.text)));
  const uses = acceptedUsesByWord(db, learner.id, wanted, now);
  const words = today.words
    .map((word) => ({
      id: word.id,
      text: word.text,
      reason: word.reason,
      usedToday: word.usedToday,
      acceptedUses: Math.min(uses.get(normalizeWord(word.text)) ?? 0, REAL_USES_TO_ACTIVE),
      requiredUses: REAL_USES_TO_ACTIVE,
    }))
    .filter((word) => word.acceptedUses < word.requiredUses)
    .slice(0, MAX_EDGE_WORDS);
  return { day: today.day, words };
}
