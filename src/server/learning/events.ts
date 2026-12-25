import type { DatabaseSync } from "node:sqlite";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { runImmediate } from "../db/transaction";
import { ConflictError } from "../errors";
import { normalizeWord } from "./priority/intake";
import {
  applyReaction,
  applyRealUse,
  comebackAfter,
  extendSuccessStreak,
  markKnown,
  NO_SUCCESS,
  productiveAfterAnswer,
  recordAnswer,
  staysKnown,
  type SuccessStreak,
} from "./priority/rules";
import { DAY_MS, RARE_CHECK_DAYS, REAL_USES_TO_ACTIVE } from "./priority/settings";
import type { Reaction, StoredWord, WordSource, WordStatus } from "./priority/types";

const learningEventKinds = [
  "evidence",
  "own_use",
  "practice_answer",
  "practice_reaction",
  "word_hidden",
  "word_added",
  "word_edited",
  "level_selected",
  "word_check_answer",
  "word_introduced",
  "word_of_day",
  "practice_familiarity",
  "word_state_seed",
  "real_use_sync",
] as const;
export const MAX_LEARNING_JOURNAL_BYTES = 8 * 1024 * 1024;

export type LearningEventKind = (typeof learningEventKinds)[number];
export type EventPayload = Record<string, unknown>;

export interface LearningEvent {
  eventId: string;
  deviceId: string;
  deviceSeq: number;
  kind: LearningEventKind;
  occurredAt: string;
  wordId: string | null;
  payload: EventPayload;
  replayable: boolean;
}

const flag = z.union([z.boolean(), z.literal(0), z.literal(1)]);
const textId = z.string().min(1).max(200);
const nullableTextId = textId.nullable();
const level = z.enum(["A2", "B1", "B2", "C1"]);
const answer = z.enum(["use", "know_unused", "not_sure", "new"]);
const reaction = z.enum(["already_know", "too_easy", "not_relevant", "too_hard"]);
const source = z.enum(["saved", "starter", "word_check", "added"]);
const programKind = z.enum(["browser", "mail", "chat", "documents", "other"]);
const status = z.enum(["learning", "ready", "active", "hidden"]);
const band = z.enum(["core", "common", "uncommon", "rare"]).nullable();

const payloadSchemas = {
  evidence: z.object({
    sourceEventId: textId,
    evidenceKind: z.enum(["assisted_use", "written_attempt", "spoken_attempt", "independent_writing", "independent_speaking", "own_word_wrong"]),
    attemptId: nullableTextId.optional(),
    verdict: z.enum(["used_well", "almost", "not_yet"]).nullable().optional(),
    cue: z.enum(["shown", "hidden"]).nullable().optional(),
    hintUsed: flag.optional(),
    transcriptEdited: flag.optional(),
    documentId: nullableTextId.optional(),
    programKind: programKind.nullable().optional(),
  }).strict(),
  own_use: z.object({
    sourceEventId: textId,
    evidenceKind: z.enum(["independent_writing", "independent_speaking"]).optional(),
    useKind: z.enum(["independent_writing", "independent_speaking"]).optional(),
    attemptId: nullableTextId.optional(),
    verdict: z.enum(["used_well", "almost", "not_yet"]).nullable().optional(),
    cue: z.enum(["shown", "hidden"]).nullable().optional(),
    hintUsed: flag.optional(),
    transcriptEdited: flag.optional(),
    documentId: nullableTextId,
    programKind: programKind.nullable().optional(),
  }).strict(),
  practice_answer: z.object({
    sourceEventId: textId,
    rung: z.number().int().min(1).max(6),
    productive: flag,
    correct: flag,
    usedHint: flag,
    taskType: z.enum(["cloze", "meaning_recognition", "definition_match", "collocation_fill", "meaning_to_word", "define_in_own_words", "use_in_sentence"]).nullable().optional(),
    hintLevel: z.number().int().min(0).max(3).optional(),
    responseMs: z.number().int().nonnegative().nullable().optional(),
    aiVerdict: z.enum(["pass", "almost", "fail", "unavailable"]).nullable().optional(),
  }).strict(),
  practice_reaction: z.object({ sourcePracticeEventId: textId, reaction, correct: flag, simultaneous: flag.optional() }).strict(),
  word_hidden: z.object({ sourcePracticeEventId: textId, reaction: z.literal("not_relevant"), correct: flag, simultaneous: flag.optional() }).strict(),
  word_added: z.object({ expressionId: textId, familiarity: z.enum(["new", "known_unused", "used"]) }).strict(),
  word_edited: z.object({
    expressionId: textId,
    meaningChanged: flag,
    sourceSentenceChanged: flag,
    familiarityChanged: flag,
  }).strict(),
  level_selected: z.object({ level }).strict(),
  word_check_answer: z.object({
    entryId: textId,
    level: level.nullable(),
    answer,
    applied: z.boolean().optional(),
  }).strict(),
  word_introduced: z.object({ introducedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).strict(),
  word_of_day: z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), position: z.number().int().min(1).max(10), wordId: textId }).strict(),
  practice_familiarity: z.object({ rating: z.enum(["unknown", "seen_in_context", "know_not_using", "actively_using"]) }).strict(),
  word_state_seed: z.object({
    source,
    status,
    band,
    rung: z.number().int().min(1).max(6),
    productiveAnswers: z.number().int().nonnegative(),
    realUseCount: z.number().int().nonnegative(),
    realUseDocuments: z.number().int().nonnegative(),
    realUseDays: z.number().int().nonnegative(),
    realUseLastAt: z.string().nullable(),
    consecutiveErrors: z.number().int().nonnegative(),
    answers: z.number().int().nonnegative(),
    correctAnswers: z.number().int().nonnegative(),
    deepKnown: z.number().int().nonnegative(),
    bland: z.number().int().nonnegative(),
    introducedOn: z.string().nullable(),
    lastPracticedAt: z.string().nullable(),
    nextAt: z.string().nullable(),
    wordCheckAnswer: answer.nullable(),
    level: level.nullable().optional(),
    knownSince: z.string().nullable().optional(),
    createdAt: z.string(),
    updatedAt: z.string(),
  }).strict(),
  real_use_sync: z.object({ syncAt: z.string() }).strict(),
} satisfies Record<LearningEventKind, z.ZodType>;

const envelopeSchema = z.object({
  eventId: z.string().min(1).max(120),
  deviceId: z.string().regex(/^[a-f0-9]{32}$/),
  deviceSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(learningEventKinds),
  occurredAt: z.string().refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
  wordId: nullableTextId,
  payload: z.record(z.string(), z.unknown()),
  replayable: z.boolean(),
}).strict();

const learningJournalV1Schema = z.object({
  formatVersion: z.literal(1),
  exportedAt: z.string().refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
  events: z.array(envelopeSchema).max(50_000),
}).strict();

const learningJournalIdentitySchema = z.object({
  wordId: textId,
  text: z.string().min(1).max(500),
  normalized: z.string().min(1).max(500),
}).strict();

const learningJournalV2Schema = z.object({
  formatVersion: z.literal(2),
  exportedAt: z.string().refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
  identities: z.array(learningJournalIdentitySchema).max(50_000),
  events: z.array(envelopeSchema).max(50_000),
}).strict();

export const learningJournalFileSchema = z.discriminatedUnion("formatVersion", [
  learningJournalV1Schema,
  learningJournalV2Schema,
]);

export type LearningJournalFile = z.infer<typeof learningJournalFileSchema>;

export interface LearningJournalImportResult {
  imported: number;
  alreadyPresent: number;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function parseLearningEvent(value: unknown): LearningEvent {
  const event = envelopeSchema.parse(value);
  if (event.eventId !== `${event.deviceId}:${event.deviceSeq}`) throw new TypeError("Invalid learning event identity");
  const payload = payloadSchemas[event.kind].parse(event.payload) as EventPayload;
  return { ...event, payload };
}

export function appendLearningEvent(
  db: DatabaseSync,
  learnerId: string,
  input: {
    kind: LearningEventKind;
    occurredAt: string;
    wordId?: string | null;
    payload: EventPayload;
    replayable?: boolean;
  },
): LearningEvent {
  if (!learnerId) throw new TypeError("appendLearningEvent requires a learner id");
  const payload = payloadSchemas[input.kind].parse(input.payload);
  const occurredAt = new Date(input.occurredAt);
  if (!Number.isFinite(occurredAt.getTime())) throw new TypeError("Invalid learning event time");
  return runImmediate(db, (tx) => {
    const identity = tx.prepare(`SELECT learning_device_id AS device_id, learning_event_sequence AS device_seq
      FROM learners WHERE id = ?`).get(learnerId) as { device_id: string; device_seq: number } | undefined;
    if (!identity?.device_id) throw new Error("Learning device identity is missing");
    tx.prepare("UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = ?").run(learnerId);
    const row = tx.prepare("SELECT learning_event_sequence AS device_seq FROM learners WHERE id = ?").get(learnerId) as
      { device_seq: number } | undefined;
    if (!row || !Number.isSafeInteger(row.device_seq) || row.device_seq <= 0) throw new Error("Learning event sequence is invalid");
    const event: LearningEvent = {
      eventId: `${identity.device_id}:${row.device_seq}`,
      deviceId: identity.device_id,
      deviceSeq: row.device_seq,
      kind: input.kind,
      occurredAt: occurredAt.toISOString(),
      wordId: input.wordId ?? null,
      payload,
      replayable: input.replayable ?? false,
    };
    const checked = parseLearningEvent(event);
    tx.prepare(`INSERT INTO learning_events
      (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(checked.eventId, learnerId, checked.deviceId, checked.deviceSeq, checked.kind, checked.occurredAt,
        checked.wordId, JSON.stringify(checked.payload), checked.replayable ? 1 : 0);
    return checked;
  });
}

export function appendWordProgressSeed(
  db: DatabaseSync,
  learnerId: string,
  wordId: string,
  occurredAt: string,
): LearningEvent | null {
  const row = db.prepare(`SELECT source, status, band, rung, productive_answers, real_use_count,
      real_use_documents, real_use_days, real_use_last_at, consecutive_errors, answers, correct_answers,
      deep_known, bland, introduced_on, last_practiced_at, next_at, word_check_answer, level, known_since, created_at, updated_at
    FROM word_progress WHERE learner_id = ? AND expression_id = ?`).get(learnerId, wordId) as {
    source: WordSource; status: WordStatus; band: "core" | "common" | "uncommon" | "rare" | null;
    rung: number; productive_answers: number; real_use_count: number; real_use_documents: number;
    real_use_days: number; real_use_last_at: string | null; consecutive_errors: number; answers: number;
    correct_answers: number; deep_known: number; bland: number; introduced_on: string | null;
    last_practiced_at: string | null; next_at: string | null; word_check_answer: WordProgressState["wordCheckAnswer"];
    level: WordProgressState["level"]; known_since: string | null; created_at: string; updated_at: string;
  } | undefined;
  if (!row) return null;
  return appendLearningEvent(db, learnerId, {
    kind: "word_state_seed",
    occurredAt,
    wordId,
    replayable: true,
    payload: {
      source: row.source, status: row.status, band: row.band, rung: row.rung,
      productiveAnswers: row.productive_answers, realUseCount: row.real_use_count,
      realUseDocuments: row.real_use_documents, realUseDays: row.real_use_days,
      realUseLastAt: row.real_use_last_at, consecutiveErrors: row.consecutive_errors,
      answers: row.answers, correctAnswers: row.correct_answers, deepKnown: row.deep_known,
      bland: row.bland, introducedOn: row.introduced_on, lastPracticedAt: row.last_practiced_at,
      nextAt: row.next_at, wordCheckAnswer: row.word_check_answer, level: row.level,
      ...(row.known_since ? { knownSince: row.known_since } : {}),
      createdAt: row.created_at, updatedAt: row.updated_at,
    },
  });
}

export function listLearningEvents(db: DatabaseSync, learnerId: string): LearningEvent[] {
  if (!learnerId) throw new TypeError("listLearningEvents requires a learner id");
  const rows = db.prepare(`SELECT event_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable
    FROM learning_events WHERE learner_id = ? ORDER BY occurred_at, device_id, device_seq`).all(learnerId) as unknown as {
    event_id: string;
    device_id: string;
    device_seq: number;
    kind: LearningEventKind;
    occurred_at: string;
    word_id: string | null;
    payload_json: string;
    replayable: number;
  }[];
  return rows.map((row) => parseLearningEvent({
    eventId: row.event_id,
    deviceId: row.device_id,
    deviceSeq: Number(row.device_seq),
    kind: row.kind,
    occurredAt: row.occurred_at,
    wordId: row.word_id,
    payload: JSON.parse(row.payload_json),
    replayable: row.replayable === 1,
  }));
}

export function exportLearningJournal(db: DatabaseSync, learnerId: string, exportedAt = new Date()): LearningJournalFile {
  if (!learnerId) throw new TypeError("exportLearningJournal requires a learner id");
  const parsedAt = new Date(exportedAt);
  if (!Number.isFinite(parsedAt.getTime())) throw new TypeError("Invalid export time");
  const identitiesById = new Map<string, { wordId: string; text: string; normalized: string }>();
  const identityRows = db.prepare("SELECT word_id, text, normalized FROM learning_word_identity WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string; normalized: string }[];
  const progressRows = db.prepare("SELECT expression_id AS word_id, text, normalized FROM word_progress WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string; normalized: string }[];
  const expressionRows = db.prepare("SELECT id AS word_id, text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string }[];
  for (const row of identityRows) {
    identitiesById.set(row.word_id, { wordId: row.word_id, text: row.text, normalized: row.normalized });
  }
  for (const row of progressRows) {
    identitiesById.set(row.word_id, { wordId: row.word_id, text: row.text, normalized: row.normalized });
  }
  for (const row of expressionRows) {
    identitiesById.set(row.word_id, { wordId: row.word_id, text: row.text, normalized: normalizeWord(row.text) });
  }
  const identities = [...identitiesById.values()].sort((a, b) => a.wordId.localeCompare(b.wordId));
  const file = learningJournalFileSchema.parse({
    formatVersion: 2,
    exportedAt: parsedAt.toISOString(),
    identities,
    events: listLearningEvents(db, learnerId),
  });
  if (Buffer.byteLength(`${JSON.stringify(file, null, 2)}\n`, "utf8") > MAX_LEARNING_JOURNAL_BYTES) {
    throw new RangeError("Learning journal export is too large");
  }
  return file;
}

export function importLearningJournal(
  db: DatabaseSync,
  learnerId: string,
  input: unknown,
): LearningJournalImportResult {
  if (!learnerId) throw new TypeError("importLearningJournal requires a learner id");
  const file = learningJournalFileSchema.parse(input);
  const incoming = file.events.map(parseLearningEvent);
  if (file.formatVersion === 1) {
    const knownWords = db.prepare(`SELECT word_id FROM learning_word_identity WHERE learner_id = ?
      UNION
      SELECT expression_id AS word_id FROM word_progress WHERE learner_id = ?
      UNION
      SELECT id AS word_id FROM expressions WHERE learner_id = ?`).all(learnerId, learnerId, learnerId) as
      unknown as { word_id: string }[];
    const knownWordIds = new Set(knownWords.map((word) => word.word_id));
    if (incoming.some((event) => event.wordId !== null && !knownWordIds.has(event.wordId))) {
      throw new TypeError("This learning journal does not contain word identities");
    }
  }
  const identities = file.formatVersion === 2 ? file.identities : [];
  const identitiesById = new Map<string, { wordId: string; text: string; normalized: string }>();
  for (const identity of identities) {
    if (normalizeWord(identity.text) !== identity.normalized) throw new TypeError("Invalid learning journal word identity");
    const previous = identitiesById.get(identity.wordId);
    if (previous && stableJson(previous) !== stableJson(identity)) throw new ConflictError();
    identitiesById.set(identity.wordId, identity);
  }
  const unique = new Map<string, LearningEvent>();
  for (const event of incoming) {
    const previous = unique.get(event.eventId);
    if (previous && stableJson(previous) !== stableJson(event)) {
      throw new ConflictError();
    }
    unique.set(event.eventId, event);
  }

  return runImmediate(db, (tx) => {
    let imported = 0;
    let alreadyPresent = 0;
    const saveIdentity = tx.prepare(`INSERT OR IGNORE INTO learning_word_identity (learner_id, word_id, text, normalized)
      VALUES (?, ?, ?, ?)`);
    for (const identity of identitiesById.values()) {
      saveIdentity.run(learnerId, identity.wordId, identity.text, identity.normalized);
    }
    const find = tx.prepare(`SELECT learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable
      FROM learning_events WHERE event_id = ?`);
    const insert = tx.prepare(`INSERT INTO learning_events
      (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const event of unique.values()) {
      const existing = find.get(event.eventId) as {
        learner_id: string; device_id: string; device_seq: number; kind: LearningEventKind;
        occurred_at: string; word_id: string | null; payload_json: string; replayable: number;
      } | undefined;
      if (existing) {
        const same = existing.learner_id === learnerId && existing.device_id === event.deviceId &&
          Number(existing.device_seq) === event.deviceSeq && existing.kind === event.kind &&
          existing.occurred_at === event.occurredAt && existing.word_id === event.wordId &&
          stableJson(JSON.parse(existing.payload_json)) === stableJson(event.payload) &&
          (existing.replayable === 1) === event.replayable;
        if (!same) throw new ConflictError();
        alreadyPresent++;
        continue;
      }
      insert.run(event.eventId, learnerId, event.deviceId, event.deviceSeq, event.kind, event.occurredAt,
        event.wordId, JSON.stringify(event.payload), event.replayable ? 1 : 0);
      imported++;
    }
    const identity = tx.prepare("SELECT learning_device_id AS device_id FROM learners WHERE id = ?")
      .get(learnerId) as { device_id: string } | undefined;
    if (identity?.device_id) {
      tx.prepare(`UPDATE learners SET learning_event_sequence = MAX(learning_event_sequence,
        (SELECT COALESCE(MAX(device_seq), 0) FROM learning_events
          WHERE learner_id = ? AND device_id = ?))
        WHERE id = ?`).run(learnerId, identity.device_id, learnerId);
    }
    if (imported > 0 || identitiesById.size > 0) rebuildLearningProgress(tx, learnerId);
    return { imported, alreadyPresent };
  });
}

export function writeLearningJournalFile(filePath: string, file: LearningJournalFile): void {
  const parsed = learningJournalFileSchema.parse(file);
  const contents = `${JSON.stringify(parsed, null, 2)}\n`;
  if (Buffer.byteLength(contents, "utf8") > MAX_LEARNING_JOURNAL_BYTES) throw new RangeError("Learning journal export is too large");
  writeFileSync(path.resolve(filePath), contents, { encoding: "utf8", flag: "wx" });
}

export function readLearningJournalFile(filePath: string): LearningJournalFile {
  if (statSync(path.resolve(filePath)).size > MAX_LEARNING_JOURNAL_BYTES) throw new RangeError("Learning journal file is too large");
  const parsed = learningJournalFileSchema.parse(JSON.parse(readFileSync(path.resolve(filePath), "utf8")));
  parsed.events.forEach(parseLearningEvent);
  if (parsed.formatVersion === 2) {
    for (const identity of parsed.identities) {
      if (normalizeWord(identity.text) !== identity.normalized) throw new TypeError("Invalid learning journal word identity");
    }
  }
  return parsed;
}

export interface WordProgressState {
  wordId: string;
  source: WordSource;
  status: WordStatus;
  band: "core" | "common" | "uncommon" | "rare" | null;
  rung: number;
  productiveAnswers: number;
  realUseCount: number;
  realUseDocuments: number;
  realUseDays: number;
  realUseLastAt: string | null;
  consecutiveErrors: number;
  answers: number;
  correctAnswers: number;
  deepKnown: number;
  bland: number;
  introducedOn: string | null;
  lastPracticedAt: string | null;
  nextAt: string | null;
  wordCheckAnswer: "use" | "know_unused" | "not_sure" | "new" | null;
  level: "A2" | "B1" | "B2" | "C1" | null;
  knownSince: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WordIdentity {
  wordId: string;
  normalized: string;
}

export function reduceLearningEvents(
  sourceEvents: readonly LearningEvent[],
  identities: readonly WordIdentity[] = [],
): Map<string, WordProgressState> {
  const byId = new Map<string, LearningEvent>();
  for (const raw of sourceEvents) {
    const event = parseLearningEvent(raw);
    const previous = byId.get(event.eventId);
    if (previous && JSON.stringify(previous) !== JSON.stringify(event)) throw new TypeError("Conflicting learning event id");
    byId.set(event.eventId, event);
  }
  const events = inReplayOrder([...byId.values()]);
  const states = new Map<string, WordProgressState>();
  const identitiesByWord = new Map(identities.map((item) => [item.wordId, item.normalized]));
  const successStreak = new Map<string, SuccessStreak>();
  const seededByText = new Map<string, { wordId: string; deviceId: string }>();
  const ownUseEvents: LearningEvent[] = [];
  let lastKnown: LearningEvent | null = null;
  const answersBySourceId = new Map<string, LearningEvent>();
  for (const event of events) {
    if (event.kind === "practice_answer") {
      answersBySourceId.set((event.payload as PracticeAnswerPayload).sourceEventId, event);
    }
  }
  const simultaneousReactions = new Map<string, PracticeReactionPayload>();
  for (const event of events) {
    if (event.kind !== "practice_reaction" && event.kind !== "word_hidden") continue;
    const payload = event.payload as PracticeReactionPayload;
    if (bool(payload.simultaneous) && answersBySourceId.has(payload.sourcePracticeEventId)) {
      simultaneousReactions.set(payload.sourcePracticeEventId, payload);
    }
  }

  for (const event of events) {
    if (event.kind === "practice_answer" && event.wordId) {
      const payload = event.payload as PracticeAnswerPayload;
      const scored = payload.aiVerdict !== "unavailable";
      const streakKey = normalizedKey(event.wordId, identitiesByWord);
      const word = states.get(event.wordId);
      const pairedReaction = simultaneousReactions.get(payload.sourceEventId);
      if (event.replayable && scored && word) {
        applyPracticeAnswer(word, payload, event.occurredAt, (successStreak.get(streakKey) ?? NO_SUCCESS).count,
          pairedReaction?.reaction as Reaction | undefined);
      }
      if (scored) {
        successStreak.set(streakKey, extendSuccessStreak(successStreak.get(streakKey) ?? NO_SUCCESS,
          bool(payload.correct) && !bool(payload.usedHint) && payload.aiVerdict !== "almost", event.occurredAt));
      }
      continue;
    }
    if (event.kind === "own_use") {
      ownUseEvents.push(event);
      continue;
    }
    if (event.kind === "word_check_answer" && event.wordId) {
      const payload = event.payload as WordCheckAnswerPayload;
      if (event.replayable && payload.applied === true && payload.answer === "use") states.delete(event.wordId);
      continue;
    }
    if (event.kind === "word_introduced" && event.wordId && event.replayable) {
      const word = states.get(event.wordId);
      // A word can be offered as new again on a later day; its first day stays.
      if (word) word.introducedOn ??= (event.payload as { introducedOn: string }).introducedOn;
      continue;
    }
    if (event.kind === "practice_reaction" || event.kind === "word_hidden") {
      if (!event.replayable || !event.wordId) continue;
      const payload = event.payload as PracticeReactionPayload;
      if (bool(payload.simultaneous) && answersBySourceId.has(payload.sourcePracticeEventId)) continue;
      const word = states.get(event.wordId);
      if (word) applyPracticeReaction(word, payload, event.occurredAt);
      continue;
    }
    if (event.kind === "practice_familiarity" && event.wordId) {
      const word = states.get(event.wordId);
      const rating = (event.payload as { rating: string }).rating;
      if (word && word.status !== "hidden" && rating === "actively_using") {
        applyKnown(word, event.occurredAt);
        lastKnown = event;
      }
      continue;
    }
    if (event.kind === "word_state_seed" && event.wordId && event.replayable) {
      // A corrected Word check answer replaces the word with a new one for the
      // same text. One device never keeps both.
      const key = normalizedKey(event.wordId, identitiesByWord);
      const previous = seededByText.get(key);
      if (previous && previous.wordId !== event.wordId && previous.deviceId === event.deviceId) states.delete(previous.wordId);
      seededByText.set(key, { wordId: event.wordId, deviceId: event.deviceId });
      states.set(event.wordId, seedState(event.wordId, event.payload as StateSeedPayload));
      continue;
    }
    if (event.kind === "real_use_sync" && event.wordId && event.replayable) {
      const word = states.get(event.wordId);
      if (word) {
        applyRealUseSync(word, event.wordId, event.occurredAt, ownUseEvents, identitiesByWord);
        // "I use it" is journaled first and then counts pending uses before it
        // sets the return date, so its own date is the one that stays.
        if (lastKnown?.wordId === event.wordId && lastKnown.deviceId === event.deviceId &&
          lastKnown.deviceSeq + 1 === event.deviceSeq && lastKnown.occurredAt === event.occurredAt) {
          applyKnown(word, event.occurredAt);
        }
      }
    }
  }
  return states;
}

export function rebuildLearningProgress(db: DatabaseSync, learnerId: string): Map<string, WordProgressState> {
  const events = listLearningEvents(db, learnerId);
  const identityRows = db.prepare("SELECT word_id, text, normalized FROM learning_word_identity WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string; normalized: string }[];
  const progressRows = db.prepare("SELECT expression_id AS word_id, text, normalized FROM word_progress WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string; normalized: string }[];
  const expressions = db.prepare("SELECT id AS word_id, text FROM expressions WHERE learner_id = ?")
    .all(learnerId) as unknown as { word_id: string; text: string }[];
  const identityById = new Map(identityRows.map((row) => [row.word_id, { text: row.text, normalized: row.normalized }]));
  for (const row of progressRows) identityById.set(row.word_id, { text: row.text, normalized: row.normalized });
  for (const expression of expressions) {
    identityById.set(expression.word_id, { text: expression.text, normalized: normalizeWord(expression.text) });
  }
  const states = reduceLearningEvents(events, [...identityById].map(([wordId, identity]) => ({ wordId, normalized: identity.normalized })));
  return runImmediate(db, (tx) => {
    const save = tx.prepare(`INSERT INTO word_progress
      (expression_id, learner_id, text, normalized, source, status, band, rung, productive_answers,
       real_use_count, real_use_documents, real_use_days, real_use_last_at, consecutive_errors,
       answers, correct_answers, deep_known, bland, introduced_on, last_practiced_at, next_at,
       word_check_answer, level, known_since, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (expression_id) DO UPDATE SET
        text = excluded.text, normalized = excluded.normalized, source = excluded.source,
        status = excluded.status, band = excluded.band, rung = excluded.rung,
        productive_answers = excluded.productive_answers, real_use_count = excluded.real_use_count,
        real_use_documents = excluded.real_use_documents, real_use_days = excluded.real_use_days,
        real_use_last_at = excluded.real_use_last_at, consecutive_errors = excluded.consecutive_errors,
        answers = excluded.answers, correct_answers = excluded.correct_answers,
        deep_known = excluded.deep_known, bland = excluded.bland, introduced_on = excluded.introduced_on,
        last_practiced_at = excluded.last_practiced_at, next_at = excluded.next_at,
        word_check_answer = excluded.word_check_answer, level = excluded.level, known_since = excluded.known_since,
        updated_at = excluded.updated_at
      WHERE word_progress.learner_id = excluded.learner_id`);
    for (const [wordId, state] of states) {
      const identity = identityById.get(wordId);
      if (!identity) continue;
      save.run(wordId, learnerId, identity.text, identity.normalized, state.source, state.status, state.band, state.rung,
        state.productiveAnswers, state.realUseCount, state.realUseDocuments, state.realUseDays, state.realUseLastAt,
        state.consecutiveErrors, state.answers, state.correctAnswers, state.deepKnown, state.bland, state.introducedOn,
        state.lastPracticedAt, state.nextAt, state.wordCheckAnswer, state.level, state.knownSince, state.createdAt, state.updatedAt);
    }
    return states;
  });
}

// The one order in which events are replayed, whatever order they arrive in.
// Events of one device follow its own sequence: that is the order in which the
// state really changed. Their times can disagree with it, because a word may be
// created a few milliseconds after the round that shows it, and a clock can be
// set back. An event therefore counts as no earlier than the one before it on
// its device, and devices are then merged by that time.
function inReplayOrder(events: readonly LearningEvent[]): LearningEvent[] {
  const latestByDevice = new Map<string, string>();
  return [...events]
    .sort((a, b) => compareText(a.deviceId, b.deviceId) || a.deviceSeq - b.deviceSeq)
    .map((event) => {
      const latest = latestByDevice.get(event.deviceId);
      const at = latest !== undefined && latest > event.occurredAt ? latest : event.occurredAt;
      latestByDevice.set(event.deviceId, at);
      return { event, at };
    })
    // Sorting is stable, so equal times keep the device order made above.
    .sort((a, b) => compareText(a.at, b.at))
    .map(({ event }) => event);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type StateSeedPayload = z.infer<typeof payloadSchemas.word_state_seed>;
type PracticeAnswerPayload = z.infer<typeof payloadSchemas.practice_answer>;
type PracticeReactionPayload = z.infer<typeof payloadSchemas.practice_reaction> | z.infer<typeof payloadSchemas.word_hidden>;
type WordCheckAnswerPayload = z.infer<typeof payloadSchemas.word_check_answer>;
type OwnUsePayload = z.infer<typeof payloadSchemas.own_use>;

function seedState(wordId: string, payload: StateSeedPayload): WordProgressState {
  return {
    wordId,
    source: payload.source,
    status: payload.status,
    band: payload.band,
    rung: payload.rung,
    productiveAnswers: payload.productiveAnswers,
    realUseCount: payload.realUseCount,
    realUseDocuments: payload.realUseDocuments,
    realUseDays: payload.realUseDays,
    realUseLastAt: payload.realUseLastAt,
    consecutiveErrors: payload.consecutiveErrors,
    answers: payload.answers,
    correctAnswers: payload.correctAnswers,
    deepKnown: payload.deepKnown,
    bland: payload.bland,
    introducedOn: payload.introducedOn,
    lastPracticedAt: payload.lastPracticedAt,
    nextAt: payload.nextAt,
    wordCheckAnswer: payload.wordCheckAnswer,
    level: payload.level ?? null,
    knownSince: payload.knownSince ?? null,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
  };
}

function applyPracticeAnswer(
  word: WordProgressState,
  payload: PracticeAnswerPayload,
  occurredAt: string,
  streak: number,
  reaction?: Reaction,
): void {
  const input = {
    expressionId: word.wordId,
    rung: payload.rung,
    productive: bool(payload.productive),
    correct: bool(payload.correct),
    usedHint: bool(payload.usedHint),
    taskType: payload.taskType ?? undefined,
    hintLevel: payload.hintLevel,
    responseMs: payload.responseMs,
    aiVerdict: payload.aiVerdict,
    reaction,
  };
  const stored = toStoredWord(word, streak);
  const errorsAfter = input.correct ? 0 : word.consecutiveErrors + 1;
  const result = recordAnswer(input, stored, new Date(occurredAt), errorsAfter);
  word.status = result.status;
  word.rung = result.nextRung;
  word.nextAt = result.comesBackAt;
  word.knownSince = staysKnown(stored, input) ? word.knownSince : null;
  word.lastPracticedAt = occurredAt;
  word.updatedAt = occurredAt;
  if (reaction === "not_relevant") {
    word.consecutiveErrors = 0;
    return;
  }
  const steppedDown = errorsAfter >= 2 && !input.correct;
  word.answers += 1;
  word.correctAnswers += input.correct ? 1 : 0;
  word.consecutiveErrors = steppedDown || input.correct ? 0 : errorsAfter;
  word.productiveAnswers = productiveAfterAnswer(stored, input, errorsAfter);
  if (reaction === "too_easy") word.bland += 1;
}

function applyKnown(word: WordProgressState, occurredAt: string): void {
  if (word.status === "hidden") return;
  const known = markKnown(toStoredWord(word, 0), new Date(occurredAt));
  word.status = known.status;
  word.rung = known.rung;
  word.consecutiveErrors = 0;
  word.nextAt = known.comesBackAt;
  word.knownSince = known.knownSince;
  word.updatedAt = occurredAt;
}

function applyPracticeReaction(word: WordProgressState, payload: PracticeReactionPayload, occurredAt: string): void {
  const reactionValue = payload.reaction as Reaction;
  const stored = toStoredWord(word, 0);
  const outcome = word.status === "hidden" ? { status: "hidden" as const, rung: word.rung } : applyReaction(stored, reactionValue);
  const comesBackAt = comebackAfter(stored, {
    expressionId: word.wordId,
    rung: word.rung,
    productive: false,
    correct: bool(payload.correct),
    usedHint: true,
    reaction: reactionValue,
  }, outcome, new Date(occurredAt));
  word.status = outcome.status;
  word.rung = outcome.rung;
  word.nextAt = comesBackAt;
  word.knownSince = staysKnown(stored, { correct: bool(payload.correct), reaction: reactionValue }) ? word.knownSince : null;
  word.updatedAt = occurredAt;
  if (word.status !== "hidden" && reactionValue === "too_easy") word.bland += 1;
}

interface UseOccurrence {
  wordId: string;
  normalized: string;
  documentId: string;
  occurredAt: string;
}

function applyRealUseSync(
  word: WordProgressState,
  wordId: string,
  syncAt: string,
  useEvents: readonly LearningEvent[],
  identities: Map<string, string>,
): void {
  const key = normalizedKey(wordId, identities);
  const occurrences = useEvents.flatMap((event): UseOccurrence[] => {
    if (!event.wordId || event.occurredAt > syncAt || normalizedKey(event.wordId, identities) !== key) return [];
    const payload = event.payload as OwnUsePayload;
    if (!payload.documentId) return [];
    return [{ wordId: event.wordId, normalized: key, documentId: payload.documentId, occurredAt: event.occurredAt }];
  });
  const documentsById = new Map<string, { documentId: string; firstAt: string; lastAt: string }>();
  for (const occurrence of occurrences) {
    const current = documentsById.get(occurrence.documentId);
    if (!current) documentsById.set(occurrence.documentId, {
      documentId: occurrence.documentId,
      firstAt: occurrence.occurredAt,
      lastAt: occurrence.occurredAt,
    });
    else {
      if (occurrence.occurredAt < current.firstAt) current.firstAt = occurrence.occurredAt;
      if (occurrence.occurredAt > current.lastAt) current.lastAt = occurrence.occurredAt;
    }
  }
  const documents = [...documentsById.values()].sort((a, b) => a.firstAt.localeCompare(b.firstAt) || a.documentId.localeCompare(b.documentId));
  if (!documents.length) return;
  const boundaryFirstAt = occurrences.reduce<string | null>((first, occurrence) => !first || occurrence.occurredAt < first ? occurrence.occurredAt : first, null);
  const boundaryLastAt = occurrences.reduce<string | null>((last, occurrence) => !last || occurrence.occurredAt > last ? occurrence.occurredAt : last, null);
  const hasVerifiedCheckpoint = Boolean(word.realUseLastAt && documents.some((document) => document.firstAt === word.realUseLastAt));
  const state = hasVerifiedCheckpoint
    ? { ...word }
    : { ...word, realUseCount: 0, realUseDays: 0, realUseLastAt: null };
  const lastAt = state.realUseLastAt;
  const aggregateHasEvidence = boundaryFirstAt !== null && boundaryLastAt !== null;
  const aggregateHasUnseenTime = boundaryLastAt !== null && (!lastAt || boundaryLastAt > lastAt);
  for (const document of documents) {
    if (!aggregateHasEvidence) continue;
    if (lastAt && document.firstAt <= lastAt) continue;
    if (hasVerifiedCheckpoint && !aggregateHasUnseenTime) continue;
    const result = applyRealUse(toStoredWord(state, 0), new Date(document.firstAt));
    state.status = result.status;
    state.realUseCount = result.realUseCount;
    state.realUseDays = result.realUseDays;
    state.realUseLastAt = result.realUseLastAt;
  }
  state.realUseDocuments = documents.length;
  let nextAt = word.nextAt;
  if (state.status === "active" && state.realUseCount < REAL_USES_TO_ACTIVE) {
    state.status = "ready";
    nextAt = syncAt;
  }
  if (state.status === "active" && word.status !== "active") {
    nextAt = new Date(Date.parse(syncAt) + RARE_CHECK_DAYS * DAY_MS).toISOString();
  }
  word.status = state.status;
  word.realUseCount = state.realUseCount;
  word.realUseDays = state.realUseDays;
  word.realUseDocuments = state.realUseDocuments;
  word.realUseLastAt = state.realUseLastAt;
  word.nextAt = nextAt;
  word.updatedAt = syncAt;
}

function toStoredWord(word: WordProgressState, successStreak: number): StoredWord {
  return {
    expressionId: word.wordId,
    learnerId: "journal",
    text: "",
    normalized: word.wordId,
    source: word.source,
    successStreak,
    status: word.status,
    band: word.band ?? "common",
    rung: word.rung,
    productiveAnswers: word.productiveAnswers,
    realUseCount: word.realUseCount,
    realUseDocuments: word.realUseDocuments,
    realUseDays: word.realUseDays,
    realUseLastAt: word.realUseLastAt,
    wordCheckAnswer: word.wordCheckAnswer,
    consecutiveErrors: word.consecutiveErrors,
    answers: word.answers,
    correctAnswers: word.correctAnswers,
    deepKnown: word.deepKnown,
    bland: word.bland,
    lastPracticedAt: word.lastPracticedAt,
    nextAt: word.nextAt,
    introducedOn: word.introducedOn,
    createdAt: word.createdAt,
    knownSince: word.knownSince,
  };
}

function normalizedKey(wordId: string, identities: Map<string, string>): string {
  return identities.get(wordId) ?? wordId;
}

function bool(value: boolean | 0 | 1 | undefined): boolean {
  return value === true || value === 1;
}
