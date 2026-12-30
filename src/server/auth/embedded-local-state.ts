import type { DatabaseSync } from "node:sqlite";
import { isEmbeddedLocalModeActive, type AppConfig } from "../config";

export const EMBEDDED_LOCAL_LEARNER_SETTING = "embedded_local_learner_id";

// Whether this is the one learner of the Mac app's own engine, as
// createEmbeddedLocalSession recorded it. Built-in models answer nobody else:
// not a copy run from source, and not another learner left in the database.
export function isEmbeddedLocalLearner(learnerId: string, db: DatabaseSync, config: AppConfig): boolean {
  return embeddedLocalLearnerId(db, config) === learnerId;
}

export function embeddedLocalLearnerId(db: DatabaseSync, config: AppConfig): string | null {
  if (!isEmbeddedLocalModeActive(config)) return null;
  const row = db.prepare(
    `SELECT l.id FROM settings s JOIN learners l ON l.id = s.value
     WHERE s.key = ? AND l.deleted_at IS NULL AND l.funding_source = 'byok'`,
  ).get(EMBEDDED_LOCAL_LEARNER_SETTING);
  return typeof row?.id === "string" ? row.id : null;
}
