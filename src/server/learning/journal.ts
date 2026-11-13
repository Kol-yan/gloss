// The independent-use journal: the words a learner actually produced in their
// own writing or speech. Both kinds are stored in `evidence_events`; neither
// stores the source text, only the word, the event kind, a document identity
// and the time. The document identity makes a repeated report idempotent.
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
  options: { until?: Date } = {},
): IndependentUseEvent[] {
  if (!learnerId) throw new TypeError("readIndependentUseEvents requires a learner id");
  const until = options.until?.toISOString();
  const rows = db
    .prepare(
      `SELECT e.kind, e.document_id, e.created_at, COALESCE(x.text, p.text) AS text
       FROM evidence_events e
       LEFT JOIN expressions x ON x.id = e.expression_id AND x.learner_id = e.learner_id
       LEFT JOIN word_progress p ON p.expression_id = e.expression_id AND p.learner_id = e.learner_id
       WHERE e.learner_id = ? AND e.kind IN ('independent_writing', 'independent_speaking')
         AND e.document_id IS NOT NULL${until ? " AND e.created_at <= ?" : ""}
       ORDER BY e.created_at, e.rowid`,
    )
    .all(...(until ? [learnerId, until] : [learnerId])) as unknown as IndependentUseRow[];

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
