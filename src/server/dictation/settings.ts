import type { DatabaseSync } from "node:sqlite";
import { DictationEditingRequest, DictationEditingSettings } from "@/shared/contracts";
import { getDb, immediate } from "../db";
import { InvalidRequestError } from "../errors";

export function readDictationEditing(learnerId: string, db: DatabaseSync = getDb()): DictationEditingSettings {
  const row = db.prepare("SELECT dictation_editing_json FROM learners WHERE id = ? AND deleted_at IS NULL")
    .get(learnerId);
  if (typeof row?.dictation_editing_json === "string") {
    try {
      const settings = DictationEditingSettings.parse(JSON.parse(row.dictation_editing_json));
      // Earlier local rows could include instructions on any level.
      const level = settings.instructions ? "custom" : settings.level === "custom" ? "clean" : settings.level;
      return { ...settings, level };
    } catch {
      // A row written by a different version can fall back to the defaults.
    }
  }
  return { enabled: true, instructions: "", model: null, level: "clean", keepHistory: true };
}

export function saveDictationEditing(
  learnerId: string, input: DictationEditingRequest, db: DatabaseSync = getDb(),
): DictationEditingSettings {
  const change = DictationEditingRequest.parse(input);
  return immediate((tx) => {
    const previous = readDictationEditing(learnerId, tx);
    const choseFixed = change.level !== undefined && change.level !== "custom";
    const instructions = change.instructions ?? (choseFixed ? "" : previous.instructions);
    let level = change.level ?? (instructions ? "custom" : previous.level);
    if (level === "custom" && !instructions) {
      if (previous.level !== "custom" || change.instructions !== "") throw new InvalidRequestError();
      level = "clean";
    }
    if (level !== "custom" && instructions) throw new InvalidRequestError();
    const settings = {
      enabled: change.enabled ?? previous.enabled,
      model: change.model === undefined ? previous.model : change.model,
      keepHistory: change.keepHistory ?? previous.keepHistory,
      level,
      instructions,
    };
    const changed = tx.prepare("UPDATE learners SET dictation_editing_json = ? WHERE id = ? AND deleted_at IS NULL")
      .run(JSON.stringify(settings), learnerId);
    if (changed.changes === 0) throw new InvalidRequestError();
    return settings;
  }, db);
}
