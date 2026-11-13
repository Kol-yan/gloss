// My words: the learner's saved expressions and the words the practice engine
// knows about, in one read-only list. Nothing here creates or changes a word.
//
// The two sources overlap: a saved expression becomes a `word_progress` row
// when practice first needs it, and a starter or Word check word has no saved
// expression at all. Entries are joined by normalized text so one word appears
// once, with the saved meaning, IPA and history taking precedence.

import type { DatabaseSync } from "node:sqlite";
import type {
  Familiarity,
  LearningWord,
  LearningWordSource,
  WordStatus,
  WordsResponse,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb } from "../db";
import type { ServerDeps } from "../deps";
import { listExpressions } from "../practice/expressions";
import { nextPracticeLabel } from "../practice/labels";
import { readIndependentUseEvents } from "./journal";
import { normalizeWord } from "./priority/intake";
import { applyRealUse } from "./priority/rules";
import { REAL_USES_TO_ACTIVE } from "./priority/settings";
import type { StoredWord } from "./priority/types";
import { starterSet } from "./starter";

interface ProgressRow {
  expression_id: string;
  text: string;
  normalized: string;
  source: string;
  status: string;
  next_at: string | null;
}

// A saved expression with `known_unused` starts on the edge; everything else
// starts as Learning, matching what the engine stores when it first
// materializes a saved word. Active is reached only through the engine's rules.
function familiarityForStatus(status: WordStatus): Familiarity {
  if (status === "active") return "used";
  if (status === "ready") return "known_unused";
  return "new";
}

function statusForSaved(familiarity: Familiarity): WordStatus {
  return familiarity === "known_unused" ? "ready" : "learning";
}

function readProgress(db: DatabaseSync, learnerId: string): ProgressRow[] {
  return db
    .prepare(
      `SELECT expression_id, text, normalized, source, status, next_at
       FROM word_progress WHERE learner_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(learnerId) as unknown as ProgressRow[];
}

// The rules only read these four counters, but the type keeps the projection
// honest about what it is: a fresh word replayed over the journal.
function realUseSeed(): StoredWord {
  return {
    expressionId: "",
    learnerId: "",
    text: "",
    normalized: "",
    source: "saved",
    status: "learning",
    band: "common",
    rung: 1,
    productiveAnswers: 0,
    realUseCount: 0,
    realUseDocuments: 0,
    realUseDays: 0,
    realUseLastAt: null,
    wordCheckAnswer: null,
    consecutiveErrors: 0,
    answers: 0,
    correctAnswers: 0,
    deepKnown: 0,
    bland: 0,
    lastPracticedAt: null,
    nextAt: null,
    introducedOn: null,
    createdAt: "",
  };
}

// Replay the learner's independent-use journal through the same spacing rule
// the engine uses. One document counts once, even when speech and writing or
// several expression ids share the same normalized word. This is a read-only
// projection: it never schedules or changes a word.
function acceptedUsesByWord(
  db: DatabaseSync,
  learnerId: string,
  wanted: ReadonlySet<string>,
  now: Date,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!wanted.size) return counts;
  const events = readIndependentUseEvents(db, learnerId, { until: now });
  const documents = new Map<string, Map<string, string>>();
  for (const event of events) {
    if (!wanted.has(event.normalizedText)) continue;
    // Match the engine: an unreadable timestamp is ignored, never replayed.
    if (!Number.isFinite(Date.parse(event.createdAt))) continue;
    const byDocument = documents.get(event.normalizedText) ?? new Map<string, string>();
    const firstAt = byDocument.get(event.documentId);
    if (!firstAt || event.createdAt < firstAt) byDocument.set(event.documentId, event.createdAt);
    documents.set(event.normalizedText, byDocument);
  }
  for (const normalized of wanted) {
    const byDocument = documents.get(normalized);
    if (!byDocument) {
      counts.set(normalized, 0);
      continue;
    }
    const ordered = [...byDocument.entries()]
      .sort(([aId, aAt], [bId, bAt]) => aAt.localeCompare(bAt) || aId.localeCompare(bId));
    let state = realUseSeed();
    for (const [, createdAt] of ordered) {
      const outcome = applyRealUse(state, new Date(createdAt));
      state = {
        ...state,
        status: outcome.status,
        realUseCount: outcome.realUseCount,
        realUseDays: outcome.realUseDays,
        realUseLastAt: outcome.realUseLastAt,
      };
    }
    counts.set(normalized, state.realUseCount);
  }
  return counts;
}

function learningWordProgress(acceptedUses: number) {
  // Continued real use can carry the journal past the threshold; the page shows
  // a bounded count so "3 of 2" never appears.
  return {
    acceptedUses: Math.min(acceptedUses, REAL_USES_TO_ACTIVE),
    requiredUses: REAL_USES_TO_ACTIVE,
  };
}

// One row per saved expression plus every practice word that is not already
// shown through a saved expression. Hidden words stay hidden from My words.
export function listWords(learner: Learner, deps: ServerDeps = {}): WordsResponse {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const saved = listExpressions(learner, deps).expressions;
  const progress = readProgress(db, learner.id);
  const progressByText = new Map<string, ProgressRow>();
  const wanted = new Set<string>();
  for (const row of progress) {
    progressByText.set(row.normalized, row);
    wanted.add(row.normalized);
  }
  for (const item of saved) wanted.add(normalizeWord(item.expression.text));
  const acceptedUses = acceptedUsesByWord(db, learner.id, wanted, now);

  const words: LearningWord[] = [];
  const shown = new Set<string>();
  for (const item of saved) {
    const normalized = normalizeWord(item.expression.text);
    if (shown.has(normalized)) continue;
    shown.add(normalized);
    const row = progressByText.get(normalized);
    // A word the learner hid stays hidden even when it is also a saved
    // expression without a separate list row.
    if (row?.status === "hidden") continue;
    words.push({
      expression: item.expression,
      entries: item.entries,
      nextPracticeLabel: item.nextPracticeLabel,
      due: item.due,
      status: row ? (row.status as WordStatus) : statusForSaved(item.expression.familiarity),
      source: (row?.source as LearningWordSource | undefined) ?? "saved",
      expressionId: item.expression.id,
      activeProgress: learningWordProgress(acceptedUses.get(normalized) ?? 0),
    });
  }

  const byText = starterSet().byText;
  for (const row of progress) {
    if (shown.has(row.normalized) || row.status === "hidden") continue;
    shown.add(row.normalized);
    const nextAt = row.next_at === null ? null : new Date(row.next_at);
    const status = row.status as WordStatus;
    words.push({
      expression: {
        id: row.expression_id,
        text: row.text,
        meaning: byText.get(row.normalized)?.definition ?? "A word from your practice.",
        ipa: null,
        familiarity: familiarityForStatus(status),
      },
      entries: [],
      nextPracticeLabel: nextAt ? nextPracticeLabel(nextAt, now) : null,
      due: nextAt === null || nextAt.getTime() <= now.getTime(),
      status,
      source: row.source as LearningWordSource,
      expressionId: null,
      activeProgress: learningWordProgress(acceptedUses.get(row.normalized) ?? 0),
    });
  }

  const statusOrder: Record<WordStatus, number> = { ready: 0, learning: 1, active: 2, hidden: 3 };
  words.sort(
    (a, b) =>
      Number(b.due) - Number(a.due) ||
      statusOrder[a.status] - statusOrder[b.status] ||
      a.expression.text.localeCompare(b.expression.text),
  );
  return { words };
}
