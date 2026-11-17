// The independent-use journal: the words a learner actually produced in their
// own writing or speech. Saved-expression evidence lives in `evidence_events`;
// own use of any learned word reported by the browser extension lives in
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

interface IndependentUseRow {
  kind: string;
  document_id: string | null;
  created_at: string;
  text: string | null;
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
  // Both sources keep their own document uniqueness. A word reported through
  // both for one document is still one document to every caller, because
  // callers group by normalized word and document id.
  const rows = db
    .prepare(
      `SELECT kind, document_id, created_at, text FROM (
         SELECT e.kind, e.document_id, e.created_at, COALESCE(x.text, p.text) AS text, 0 AS source, e.rowid AS seq
         FROM evidence_events e
         LEFT JOIN expressions x ON x.id = e.expression_id AND x.learner_id = e.learner_id
         LEFT JOIN word_progress p ON p.expression_id = e.expression_id AND p.learner_id = e.learner_id
         WHERE e.learner_id = :learner AND e.kind IN ('independent_writing', 'independent_speaking')
           AND e.document_id IS NOT NULL
         UNION ALL
         SELECT u.kind, u.document_id, u.created_at, p.text AS text, 1 AS source, u.rowid AS seq
         FROM word_use_events u
         JOIN word_progress p ON p.expression_id = u.word_id AND p.learner_id = u.learner_id
         WHERE u.learner_id = :learner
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
