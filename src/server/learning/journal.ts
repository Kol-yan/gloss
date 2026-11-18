// The independent-use journal: the words a learner actually produced in their
// own writing or speech. Saved-expression evidence lives in `evidence_events`;
// own use of any learned word reported by typing or dictation lives in
// `word_use_events`. Neither stores the source text, only the word, the event
// kind, a document identity and the time. The document identity makes a
// repeated report idempotent.
import type { DatabaseSync } from "node:sqlite";
import { newId } from "../ids";
import { normalizeWord } from "./priority/intake";

export type IndependentUseKind = "independent_writing" | "independent_speaking";

export interface IndependentUseEvent {
  normalizedText: string;
  documentId: string;
  createdAt: string;
  kind: IndependentUseKind;
}

export interface PracticeAnswerHistoryEvent {
  normalizedText: string | null;
  correct: number;
  usedHint: number;
  aiVerdict: string | null;
  createdAt: string;
  deviceId: string;
  deviceSeq: number;
}

interface IndependentUseRow {
  kind: string;
  document_id: string | null;
  created_at: string;
  text: string | null;
}

function hasLearningEventJournal(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'learning_events'").get());
}

// Reading both kinds together is what lets the word engine treat dictated
// words exactly like typed ones. Callers apply the spacing rule themselves.
export function readIndependentUseEvents(
  db: DatabaseSync,
  learnerId: string,
  options: { until?: Date; since?: Date } = {},
): IndependentUseEvent[] {
  if (!learnerId) throw new TypeError("readIndependentUseEvents requires a learner id");
  const until = options.until?.toISOString();
  const since = options.since?.toISOString();
  const bounds = `${until ? " AND created_at <= :until" : ""}${since ? " AND created_at >= :since" : ""}`;
  const hasJournal = hasLearningEventJournal(db);
  const expressionText = hasJournal ? "COALESCE(x.text, i.text, p.text)" : "COALESCE(x.text, p.text)";
  const useText = hasJournal ? "COALESCE(i.text, p.text)" : "p.text";
  const expressionIdentityJoin = hasJournal
    ? "LEFT JOIN learning_word_identity i ON i.word_id = e.expression_id AND i.learner_id = e.learner_id"
    : "";
  const useIdentityJoin = hasJournal
    ? "LEFT JOIN learning_word_identity i ON i.word_id = u.word_id AND i.learner_id = u.learner_id"
    : "";
  const importedEvents = hasJournal ? `
         UNION ALL
         SELECT COALESCE(json_extract(e.payload_json, '$.evidenceKind'), json_extract(e.payload_json, '$.useKind')) AS kind,
           json_extract(e.payload_json, '$.documentId') AS document_id, e.occurred_at AS created_at,
           COALESCE(x.text, i.text, p.text) AS text, 2 AS source, e.device_seq AS seq
         FROM learning_events e
         LEFT JOIN expressions x ON x.id = e.word_id AND x.learner_id = e.learner_id
         LEFT JOIN learning_word_identity i ON i.word_id = e.word_id AND i.learner_id = e.learner_id
         LEFT JOIN word_progress p ON p.expression_id = e.word_id AND p.learner_id = e.learner_id
         WHERE e.learner_id = :learner AND e.kind = 'own_use'
           AND NOT EXISTS (
             SELECT 1 FROM evidence_events source
             WHERE source.learner_id = e.learner_id AND source.learning_event_id = e.event_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM word_use_events source
             WHERE source.learner_id = e.learner_id AND source.learning_event_id = e.event_id
           )` : "";
  // Both sources keep their own document uniqueness. A word reported through
  // both for one document is still one document to every caller, because
  // callers group by normalized word and document id.
  const rows = db
    .prepare(
      `SELECT kind, document_id, created_at, text FROM (
         SELECT e.kind, e.document_id, e.created_at, ${expressionText} AS text, 0 AS source, e.rowid AS seq
         FROM evidence_events e
         LEFT JOIN expressions x ON x.id = e.expression_id AND x.learner_id = e.learner_id
         ${expressionIdentityJoin}
         LEFT JOIN word_progress p ON p.expression_id = e.expression_id AND p.learner_id = e.learner_id
         WHERE e.learner_id = :learner AND e.kind IN ('independent_writing', 'independent_speaking')
           AND e.document_id IS NOT NULL
         UNION ALL
         SELECT u.kind, u.document_id, u.created_at, ${useText} AS text, 1 AS source, u.rowid AS seq
         FROM word_use_events u
         ${useIdentityJoin}
         LEFT JOIN word_progress p ON p.expression_id = u.word_id AND p.learner_id = u.learner_id
         WHERE u.learner_id = :learner
         ${importedEvents}
       )
       WHERE 1 = 1${bounds}
       ORDER BY created_at, source, seq`,
    )
    .all({ learner: learnerId, ...(until ? { until } : {}), ...(since ? { since } : {}) }) as unknown as IndependentUseRow[];

  const events: IndependentUseEvent[] = [];
  for (const row of rows) {
    if (!row.text || !row.document_id) continue;
    if (row.kind !== "independent_writing" && row.kind !== "independent_speaking") continue;
    events.push({
      normalizedText: normalizeWord(row.text),
      documentId: row.document_id,
      createdAt: row.created_at,
      kind: row.kind,
    });
  }
  return events;
}

export function readPracticeAnswerHistory(db: DatabaseSync, learnerId: string): PracticeAnswerHistoryEvent[] {
  if (!learnerId) throw new TypeError("readPracticeAnswerHistory requires a learner id");
  const hasJournal = hasLearningEventJournal(db);
  const identityJoin = hasJournal
    ? "LEFT JOIN learning_word_identity i ON i.word_id = e.expression_id AND i.learner_id = e.learner_id"
    : "";
  const textExpression = hasJournal ? "COALESCE(x.text, i.text, p.text)" : "COALESCE(x.text, p.text)";
  const deviceColumns = hasJournal ? "e.device_id, e.device_seq" : "'' AS device_id, 0 AS device_seq";
  const importedEvents = hasJournal ? `
      UNION ALL
      SELECT COALESCE(x.text, i.text, p.text), CAST(json_extract(e.payload_json, '$.correct') AS INTEGER),
        CAST(json_extract(e.payload_json, '$.usedHint') AS INTEGER), json_extract(e.payload_json, '$.aiVerdict'),
        e.occurred_at, e.device_id, e.device_seq, 1 AS source, e.device_seq AS seq
      FROM learning_events e
      LEFT JOIN expressions x ON x.id = e.word_id AND x.learner_id = e.learner_id
      LEFT JOIN learning_word_identity i ON i.word_id = e.word_id AND i.learner_id = e.learner_id
      LEFT JOIN word_progress p ON p.expression_id = e.word_id AND p.learner_id = e.learner_id
      WHERE e.learner_id = :learner AND e.kind = 'practice_answer'
        AND NOT EXISTS (
          SELECT 1 FROM word_practice_events source
          WHERE source.learner_id = e.learner_id AND source.learning_event_id = e.event_id
        )` : "";
  const rows = db.prepare(`SELECT normalized_text, correct, used_hint, ai_verdict, created_at, device_id, device_seq
    FROM (
      SELECT ${textExpression} AS normalized_text, e.correct, e.used_hint, e.ai_verdict, e.created_at,
        ${deviceColumns}, 0 AS source, e.rowid AS seq
      FROM word_practice_events e
      LEFT JOIN expressions x ON x.id = e.expression_id AND x.learner_id = e.learner_id
      ${identityJoin}
      LEFT JOIN word_progress p ON p.expression_id = e.expression_id AND p.learner_id = e.learner_id
      WHERE e.learner_id = :learner
      ${importedEvents}
    )
    ORDER BY created_at, device_id, device_seq, source, seq`).all({ learner: learnerId }) as unknown as {
      normalized_text: string | null;
      correct: number;
      used_hint: number;
      ai_verdict: string | null;
      created_at: string;
      device_id: string;
      device_seq: number;
    }[];

  return rows.map((row) => ({
    normalizedText: row.normalized_text ? normalizeWord(row.normalized_text) : null,
    correct: Number(row.correct),
    usedHint: Number(row.used_hint),
    aiVerdict: row.ai_verdict,
    createdAt: row.created_at,
    deviceId: row.device_id,
    deviceSeq: Number(row.device_seq),
  }));
}

export interface IndependentUseInput {
  learnerId: string;
  expressionIds: readonly string[];
  kind: IndependentUseKind;
  documentId: string;
  createdAt: string;
}

// Inserts only in an already-open write transaction. Repeated reports of the
// same document are ignored by the per-kind unique document index.
export function insertIndependentUse(db: DatabaseSync, input: IndependentUseInput): void {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO evidence_events
       (id, learner_id, expression_id, kind, created_at, document_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const expressionId of input.expressionIds) {
    insert.run(newId(), input.learnerId, expressionId, input.kind, input.createdAt, input.documentId);
  }
}
