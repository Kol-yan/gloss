import type { DatabaseSync } from "node:sqlite";
import { isEmbeddedLocalModeActive, type AppConfig } from "../config";

export const EMBEDDED_LOCAL_LEARNER_SETTING = "embedded_local_learner_id";

export function isEmbeddedLocalLearner(
  learnerId: string,
  db: DatabaseSync,
  config: AppConfig,
): boolean {
  if (!isEmbeddedLocalModeActive(config)) return false;
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(EMBEDDED_LOCAL_LEARNER_SETTING) as
    | { value: string }
    | undefined;
  return row?.value === learnerId;
}
