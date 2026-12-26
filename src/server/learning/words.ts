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
  NextUpList,
  LearningWordSource,
  WordStatus,
  WordsQuery,
  WordsResponse,
} from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb } from "../db";
import type { ServerDeps } from "../deps";
import { listExpressions } from "../practice/expressions";
import { nextPracticeLabel } from "../practice/labels";
import { readIndependentUseEvents } from "./journal";
import { belowLevelWordIds } from "./priority/engine";
import { estimateBand, normalizeWord } from "./priority/intake";
import { applyRealUse } from "./priority/rules";
import { contentWords, rankNextUp, type NextUpCandidate } from "./priority/next-up";
import { readOwnStems } from "./priority/own-text";
import { BRAND_NEW_PER_DAY, REAL_USES_TO_ACTIVE } from "./priority/settings";
import { isBrandNew, sessionReasonFor } from "./priority/scheduler";
import type { StoredWord, WordSource } from "./priority/types";
import { learningDay } from "./day";
import { currentStarterMeaning, starterSet } from "./starter";
import { getCachedPracticeTranslation } from "../practice/translations";

interface ProgressRow {
  expression_id: string;
  text: string;
  normalized: string;
  last_meaning: string | null;
  source: string;
  status: string;
  band: string | null;
  rung: number;
  productive_answers: number;
  real_use_count: number;
  real_use_documents: number;
  real_use_days: number;
  real_use_last_at: string | null;
  word_check_answer: string | null;
  consecutive_errors: number;
  answers: number;
  correct_answers: number;
  deep_known: number;
  bland: number;
  last_practiced_at: string | null;
  introduced_on: string | null;
  next_at: string | null;
  known_since: string | null;
  created_at: string;
}

interface PracticeDetailsRow {
  expression_id: string;
  example: string | null;
}

interface WordDetailFacts {
  partOfSpeech: string | null;
  origin: string | null;
  morphology: string | null;
  collocations: string[];
}

type WordListOptions = Pick<WordsQuery, "search" | "sort"> & Pick<WordsQuery, "status">;
type DatedWord = { word: LearningWord; addedAt: string };

const STATUS_ORDER: Record<WordStatus, number> = {
  learning: 0,
  ready: 1,
  active: 2,
  hidden: 3,
};

function alphaCompare(a: LearningWord, b: LearningWord): number {
  return a.expression.text.localeCompare(b.expression.text, "en", { sensitivity: "base" });
}

// Captured starter words already have a meaning in My words even when the
// saved-expression row itself has no learner-provided meaning.
export function hasDisplayedMeaning(text: string, meaning: string): boolean {
  if (meaning.trim()) return true;
  return Boolean(starterSet().byText.get(normalizeWord(text))?.definition.trim());
}

// Three plain labels for the four stored bands; no frequency numbers reach the screen.
export function frequencyLabel(band: string | null, text: string): "common" | "uncommon" | "rare" {
  const value = band ?? estimateBand(text);
  if (value === "rare") return "rare";
  if (value === "uncommon") return "uncommon";
  return "common";
}

function searchRank(word: LearningWord, query: string): number {
  const text = word.expression.text.toLocaleLowerCase("en");
  const meaning = word.expression.meaning.toLocaleLowerCase("en");
  const translation = (word.translation ?? "").toLocaleLowerCase("en");
  const example = (word.example ?? "").toLocaleLowerCase("en");
  if (text === query) return 0;
  if (text.startsWith(query)) return 1;
  if (text.includes(query)) return 2;
  if (meaning.startsWith(query)) return 3;
  if (meaning.includes(query)) return 4;
  if (translation.startsWith(query)) return 5;
  if (translation.includes(query)) return 6;
  if (example.includes(query)) return 7;
  return 8;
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
      `SELECT wp.*,
        (SELECT i.meaning FROM practice_session_items AS i
         JOIN practice_sessions AS s ON s.id = i.session_id AND s.learner_id = i.learner_id
         WHERE i.learner_id = wp.learner_id AND i.expression_id = wp.expression_id
           AND TRIM(i.meaning) <> ''
         ORDER BY s.created_at DESC, i.ordinal DESC LIMIT 1) AS last_meaning
       FROM word_progress AS wp WHERE wp.learner_id = ?
       ORDER BY wp.created_at DESC, wp.rowid DESC`,
    )
    .all(learnerId) as unknown as ProgressRow[];
}

const INTERNAL_EXAMPLE_MARKER = /\bbatch\s+[0-9a-f]{8}\b/i;

function readPracticeDetails(db: DatabaseSync, learnerId: string): Map<string, PracticeDetailsRow> {
  const rows = db.prepare(`SELECT wp.expression_id,
      (SELECT pool.example FROM practice_exercise_pool AS pool
       WHERE pool.learner_id = wp.learner_id AND pool.expression_id = wp.expression_id
         AND TRIM(pool.example) <> ''
       ORDER BY pool.created_at DESC, pool.id DESC LIMIT 1) AS example
    FROM word_progress AS wp
    WHERE wp.learner_id = ?`).all(learnerId) as unknown as PracticeDetailsRow[];
  return new Map(rows.map((row) => [row.expression_id, {
    ...row,
    example: row.example && INTERNAL_EXAMPLE_MARKER.test(row.example) ? null : row.example,
  }]));
}

// Word detail facts already stored for practice, bounded to the starter
// schema lengths. No generation: a missing fact stays null/[].
function boundDetailText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, max);
  return text ? text : null;
}

function boundDetailPhrases(value: unknown): string[] {
  const list = Array.isArray(value) ? value : (() => {
    if (typeof value !== "string") return [];
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  })();
  return list
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, 100))
    .filter(Boolean)
    .slice(0, 8);
}

function readWordDetailFacts(db: DatabaseSync, learnerId: string): Map<string, WordDetailFacts> {
  const rows = db.prepare(`SELECT expression_id, part_of_speech, origin, morphology, collocations_json
    FROM practice_word_data WHERE learner_id = ?`).all(learnerId) as unknown as Array<{
      expression_id: string; part_of_speech: string | null; origin: string | null;
      morphology: string | null; collocations_json: string;
    }>;
  return new Map(rows.map((row) => [row.expression_id, {
    partOfSpeech: boundDetailText(row.part_of_speech, 40),
    origin: boundDetailText(row.origin, 120),
    morphology: boundDetailText(row.morphology, 160),
    collocations: boundDetailPhrases(row.collocations_json),
  }]));
}

function detailsFor(
  stored: WordDetailFacts | undefined,
  starter: { partOfSpeech?: string; origin?: string; morphology?: string; collocations?: string[] } | undefined,
): WordDetailFacts {
  return {
    partOfSpeech: stored?.partOfSpeech ?? boundDetailText(starter?.partOfSpeech, 40),
    origin: stored?.origin ?? boundDetailText(starter?.origin, 120),
    morphology: stored?.morphology ?? boundDetailText(starter?.morphology, 160),
    collocations: stored && stored.collocations.length > 0
      ? stored.collocations
      : boundDetailPhrases(starter?.collocations ?? []),
  };
}

function readSavedSentences(db: DatabaseSync, learnerId: string): Map<string, string> {
  const rows = db.prepare(`SELECT text, source_sentence FROM expressions
    WHERE learner_id = ? AND source_sentence IS NOT NULL AND TRIM(source_sentence) <> ''
    ORDER BY created_at, id`).all(learnerId) as unknown as Array<{ text: string; source_sentence: string }>;
  const sentences = new Map<string, string>();
  for (const row of rows) {
    const normalized = normalizeWord(row.text);
    if (!sentences.has(normalized)) sentences.set(normalized, row.source_sentence);
  }
  return sentences;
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
export function acceptedUsesByWord(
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

interface StoredWordInput {
  learnerId: string;
  text: string;
  normalized: string;
  source: string;
  status: WordStatus;
  band: string | null;
  savedFamiliarity?: Familiarity;
  acceptedUses: number;
  progress?: ProgressRow;
}

function storedWordFor(input: StoredWordInput): StoredWord {
  const row = input.progress;
  const curated = starterSet().byText.get(input.normalized);
  return {
    level: curated?.level ?? null,
    transparent: curated?.transparent ?? false,
    expressionId: row?.expression_id ?? "",
    learnerId: input.learnerId,
    text: input.text,
    normalized: input.normalized,
    source: input.source as WordSource,
    savedByUser: input.savedFamiliarity !== undefined,
    savedFamiliarity: input.savedFamiliarity,
    status: input.status,
    band: (input.band as StoredWord["band"] | null) ?? estimateBand(input.text),
    rung: row?.rung ?? 1,
    productiveAnswers: row?.productive_answers ?? 0,
    realUseCount: input.acceptedUses,
    realUseDocuments: row?.real_use_documents ?? input.acceptedUses,
    realUseDays: row?.real_use_days ?? input.acceptedUses,
    realUseLastAt: row?.real_use_last_at ?? null,
    wordCheckAnswer: (row?.word_check_answer as StoredWord["wordCheckAnswer"]) ?? null,
    consecutiveErrors: row?.consecutive_errors ?? 0,
    answers: row?.answers ?? 0,
    correctAnswers: row?.correct_answers ?? 0,
    deepKnown: row?.deep_known ?? 0,
    bland: row?.bland ?? 0,
    lastPracticedAt: row?.last_practiced_at ?? null,
    nextAt: row?.next_at ?? null,
    introducedOn: row?.introduced_on ?? null,
    createdAt: row?.created_at ?? "",
    knownSince: row?.known_since ?? null,
  };
}

function wordReason(input: StoredWordInput): string {
  // The same line the round shows, so the list and the round never disagree.
  return sessionReasonFor(storedWordFor(input));
}

// The facts the Next up ranking reads for one listed word. The text of the
// definition, example and phrases is only compared with the person's own texts
// on this device.
function nextUpCandidate(input: StoredWordInput & {
  id: string;
  meaning: string;
  example: string | null;
  collocations: readonly string[];
  due: boolean;
  ipa: string | null;
  createdAt: string;
}): NextUpCandidate & { id: string; ipa: string | null } {
  const word = storedWordFor(input);
  return {
    id: input.id,
    ipa: input.ipa,
    word: { ...word, expressionId: word.expressionId || input.id, createdAt: word.createdAt || input.createdAt },
    facts: {
      profileWords: contentWords([input.meaning, input.example ?? "", ...input.collocations].join(" ")),
      acceptedUses: input.acceptedUses,
      due: input.due,
    },
  };
}

const NEXT_UP_MEANING_MAX = 240;
function shortMeaning(meaning: string | undefined): string | null {
  const text = meaning?.replace(/\s+/gu, " ").trim() ?? "";
  return text.length > NEXT_UP_MEANING_MAX ? `${text.slice(0, NEXT_UP_MEANING_MAX - 1).trimEnd()}\u2026` : text || null;
}

// Next up from the listed words. Runs only for the plain list, with no search
// or state filter, because the section sits above that list.
function buildNextUp(
  db: DatabaseSync,
  learnerId: string,
  now: Date,
  listed: readonly LearningWord[],
  progressByText: ReadonlyMap<string, ProgressRow>,
): NextUpList {
  const candidates = listed.map((word) => {
    const normalized = normalizeWord(word.expression.text);
    const row = progressByText.get(normalized);
    return nextUpCandidate({
      id: word.expression.id,
      learnerId,
      text: word.expression.text,
      normalized,
      source: word.source,
      status: word.status,
      band: row?.band ?? starterSet().byText.get(normalized)?.band ?? null,
      savedFamiliarity: word.expressionId !== null ? word.expression.familiarity : undefined,
      acceptedUses: word.activeProgress.acceptedUses,
      progress: row,
      meaning: word.expression.meaning,
      example: word.example ?? null,
      collocations: word.details?.collocations ?? [],
      due: word.due,
      ipa: word.expression.ipa ?? null,
      createdAt: row?.created_at ?? "",
    });
  });
  const picks = rankNextUp(candidates, readOwnStems(db, learnerId, now));
  const meanings = new Map(listed.map((word) => [normalizeWord(word.expression.text), word.expression.meaning]));
  const byId = new Map(candidates.map((candidate) => [candidate.word.normalized, candidate]));
  const { day } = learningDay(db, learnerId, now);
  // Same rule as the daily limit in the engine: still brand new and introduced today.
  const newToday = [...progressByText.values()].filter((row) => row.introduced_on === day &&
    isBrandNew(storedWordFor({ learnerId, text: row.text, normalized: row.normalized, source: row.source,
      status: row.status as WordStatus, band: row.band, acceptedUses: row.real_use_count, progress: row }))).length;
  return {
    words: picks.map((pick) => {
      const candidate = byId.get(pick.word.normalized);
      return {
        id: candidate?.id ?? pick.word.expressionId,
        text: pick.word.text,
        ipa: candidate?.ipa ?? null,
        meaning: shortMeaning(meanings.get(pick.word.normalized)),
        label: pick.label,
        reason: pick.reason,
        activeProgress: learningWordProgress(pick.word.realUseCount),
      };
    }),
    newLeft: Math.max(0, BRAND_NEW_PER_DAY - newToday),
  };
}

// One row per saved expression plus every practice word that is not already
// shown through a saved expression. Hidden words stay hidden from My words.
export function listWords(
  learner: Learner,
  deps: ServerDeps = {},
  options: WordListOptions = { search: "", sort: "recent" },
): WordsResponse {
  const db = deps.db ?? getDb();
  const now = deps.now ?? new Date();
  const saved = listExpressions(learner, deps).expressions;
  const progress = readProgress(db, learner.id);
  const practiceDetails = readPracticeDetails(db, learner.id);
  const detailFacts = readWordDetailFacts(db, learner.id);
  const savedSentences = readSavedSentences(db, learner.id);
  const createdAtByExpression = new Map(
    (db.prepare("SELECT id, created_at FROM expressions WHERE learner_id = ?").all(learner.id) as unknown as Array<{ id: string; created_at: string }>)
      .map((row) => [row.id, row.created_at]),
  );
  const progressByText = new Map<string, ProgressRow>();
  const wanted = new Set<string>();
  for (const row of progress) {
    progressByText.set(row.normalized, row);
    wanted.add(row.normalized);
  }
  for (const item of saved) wanted.add(normalizeWord(item.expression.text));
  const acceptedUses = acceptedUsesByWord(db, learner.id, wanted, now);

  const byText = starterSet().byText;
  const words: DatedWord[] = [];
  const shown = new Set<string>();
  for (const item of saved) {
    const normalized = normalizeWord(item.expression.text);
    if (shown.has(normalized)) continue;
    shown.add(normalized);
    const row = progressByText.get(normalized);
    const status = row ? (row.status as WordStatus) : statusForSaved(item.expression.familiarity);
    if (status === "hidden" && options.status !== "hidden") continue;
    if (options.status && status !== options.status) continue;
    const starter = byText.get(normalized);
    const details = practiceDetails.get(row?.expression_id ?? item.expression.id);
    const meaning = currentStarterMeaning(item.expression.text, item.expression.meaning.trim()) || starter?.definition || "";
    words.push({
      word: {
        expression: { ...item.expression, meaning, ipa: item.expression.ipa || starter?.pronunciation || null },
        reason: wordReason({ learnerId: learner.id, text: item.expression.text, normalized,
          source: row?.source ?? "saved", status, band: row?.band ?? starter?.band ?? null,
          savedFamiliarity: item.expression.familiarity, acceptedUses: acceptedUses.get(normalized) ?? 0, progress: row }),
        entries: item.entries,
        nextPracticeLabel: item.nextPracticeLabel,
        due: item.due,
        status,
        source: (row?.source as LearningWordSource | undefined) ?? "saved",
        expressionId: item.expression.id,
        activeProgress: learningWordProgress(acceptedUses.get(normalized) ?? 0),
        translation: getCachedPracticeTranslation(db, {
          word: row?.text ?? item.expression.text,
          meaning,
          language: learner.translationLanguage,
        }),
        example: savedSentences.get(normalized) || details?.example || starter?.example || null,
        frequency: frequencyLabel(row?.band ?? starter?.band ?? null, item.expression.text),
        details: detailsFor(detailFacts.get(row?.expression_id ?? item.expression.id), starter),
      },
      addedAt: createdAtByExpression.get(item.expression.id) ?? row?.created_at ?? "",
    });
  }

  // The same level rule as a round: starter words below the learner's level that
  // they never started are neither listed nor offered in Next up.
  const belowLevel = belowLevelWordIds(db, learner.id, now);
  for (const row of progress) {
    if (shown.has(row.normalized) || belowLevel.has(row.expression_id)) continue;
    shown.add(row.normalized);
    const nextAt = row.next_at === null ? null : new Date(row.next_at);
    const status = row.status as WordStatus;
    if (status === "hidden" && options.status !== "hidden") continue;
    if (options.status && status !== options.status) continue;
    const starter = byText.get(row.normalized);
    const details = practiceDetails.get(row.expression_id);
    const meaning = currentStarterMeaning(row.text, row.last_meaning ?? "") || starter?.definition || "";
    words.push({
      word: {
        expression: {
          id: row.expression_id,
          text: row.text,
          meaning,
          ipa: starter?.pronunciation ?? null,
          familiarity: familiarityForStatus(status),
        },
        entries: [],
        reason: wordReason({ learnerId: learner.id, text: row.text, normalized: row.normalized,
          source: row.source, status, band: row.band, acceptedUses: acceptedUses.get(row.normalized) ?? 0, progress: row }),
        nextPracticeLabel: nextAt ? nextPracticeLabel(nextAt, now) : null,
        due: nextAt === null || nextAt.getTime() <= now.getTime(),
        status,
        source: row.source as LearningWordSource,
        expressionId: null,
        activeProgress: learningWordProgress(acceptedUses.get(row.normalized) ?? 0),
        translation: getCachedPracticeTranslation(db, {
          word: row.text,
          meaning,
          language: learner.translationLanguage,
        }),
        example: savedSentences.get(row.normalized) || details?.example || starter?.example || null,
        frequency: frequencyLabel(row.band, row.text),
        details: detailsFor(detailFacts.get(row.expression_id), starter),
      },
      addedAt: row.created_at,
    });
  }

  const search = options.search.trim().toLocaleLowerCase("en");
  const unfiltered = !search && !options.status;
  const nextUp = unfiltered
    ? buildNextUp(db, learner.id, now, words.map(({ word }) => word), progressByText)
    : undefined;
  const matches = words.filter(({ word }) => {
    if (!search) return true;
    return [word.expression.text, word.expression.meaning, word.translation ?? "", word.example ?? ""]
      .some((value) => value.toLocaleLowerCase("en").includes(search));
  });
  matches.sort((a, b) => {
    if (search) {
      const rank = searchRank(a.word, search) - searchRank(b.word, search);
      if (rank !== 0) return rank;
    }
    if (options.sort === "alpha") return alphaCompare(a.word, b.word);
    if (options.sort === "status") {
      return STATUS_ORDER[a.word.status] - STATUS_ORDER[b.word.status] || alphaCompare(a.word, b.word);
    }
    const recent = Date.parse(b.addedAt) - Date.parse(a.addedAt);
    return (Number.isFinite(recent) ? recent : 0) || alphaCompare(a.word, b.word);
  });
  return { words: matches.map(({ word }) => word), ...(nextUp ? { nextUp } : {}) };
}
