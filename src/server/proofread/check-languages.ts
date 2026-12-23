import type { DatabaseSync } from "node:sqlite";
import { BASE_CHECK_LANGUAGE, normalizeCheckLanguages, type CheckLanguage } from "../../shared/writing/check-languages";
import { getDb } from "../db";
import { InvalidRequestError } from "../errors";

// One setting per learner: the website, the extension and the Mac app read
// and change the same row.
export function readCheckLanguages(learnerId: string, db: DatabaseSync = getDb()): CheckLanguage[] {
  const row = db.prepare("SELECT check_languages FROM learners WHERE id = ? AND deleted_at IS NULL").get(learnerId);
  return normalizeCheckLanguages(String(row?.check_languages ?? "").split(","));
}

export function saveCheckLanguages(
  learnerId: string, languages: readonly CheckLanguage[], db: DatabaseSync = getDb(),
): CheckLanguage[] {
  const chosen = normalizeCheckLanguages(languages);
  const changed = db.prepare("UPDATE learners SET check_languages = ? WHERE id = ? AND deleted_at IS NULL")
    .run(chosen.filter((code) => code !== BASE_CHECK_LANGUAGE).join(","), learnerId);
  if (changed.changes === 0) throw new InvalidRequestError();
  return chosen;
}
