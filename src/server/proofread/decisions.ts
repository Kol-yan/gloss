import type { SuggestionDecision } from "@/shared/contracts";
import type { Learner } from "../auth/sessions";
import { getDb, immediate, learnerScope } from "../db";
import type { ServerDeps } from "../deps";
import { ConflictError, NotFoundError } from "../errors";
import { readMyWords } from "../learning/my-words";
import { wordsAddedBy } from "./word-offers";
import { newId } from "../ids";

export interface DecisionResult {
  id: string;
  // The stored status after this call.
  status: SuggestionDecision;
}

// Records the learner's decision on one suggestion. pending moves to the
// decision once; repeating the same decision is a no-op; a different decision
// after a final one is a conflict. The learner filter makes another learner's
// suggestion indistinguishable from a missing one.
export function decideSuggestion(
  learner: Learner,
  suggestionId: string,
  decision: SuggestionDecision,
  deps: ServerDeps = {},
): DecisionResult {
  const now = deps.now ?? new Date();

  return immediate((db) => {
    const row = learnerScope(learner.id, db).selectOne("suggestions", {
      where: "id = :id",
      params: { id: suggestionId },
    });
    if (!row) throw new NotFoundError();

    const current = String(row.status);
    if (current === "pending") {
      db.prepare(
        `UPDATE suggestions SET status = ?, decided_at = ?
         WHERE id = ? AND learner_id = ? AND status = 'pending'`,
      ).run(decision, now.toISOString(), suggestionId, learner.id);
      if (decision === "accepted" && row.replacement !== "") {
        // Taking a word of theirs from a suggestion is assisted use, never the
        // learner's own. Recording it here keeps it distinct from real writing and
        // remains idempotent with the pending-to-accepted transition.
        const words = wordsAddedBy("", String(row.replacement), readMyWords(db, learner.id, now));
        const insert = db.prepare(`INSERT INTO evidence_events
          (id, learner_id, expression_id, kind, created_at) VALUES (?, ?, ?, 'assisted_use', ?)`);
        const insertPractised = db.prepare(`INSERT OR IGNORE INTO word_use_events
          (id, learner_id, word_id, kind, document_id, program_kind, created_at)
          VALUES (?, ?, ?, 'assisted_use', ?, NULL, ?)`);
        for (const word of words) {
          if (word.expressionId) insert.run(newId(), learner.id, word.expressionId, now.toISOString());
          else insertPractised.run(newId(), learner.id, word.id, String(row.check_run_id), now.toISOString());
        }
      }
      return { id: suggestionId, status: decision };
    }
    if (current === decision) return { id: suggestionId, status: decision };
    throw new ConflictError();
  }, deps.db ?? getDb());
}
