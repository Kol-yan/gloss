import type { DatabaseSync } from "node:sqlite";
import { DictationEditingLevel, DictationEditingRequest, DictationEditingSettings, type DictationEditingResponse } from "@/shared/contracts";
import { getDb, immediate } from "../db";
import { InvalidRequestError } from "../errors";
import { resolveDictationMode } from "./cleanup-guard";

function readSettings(stored: unknown): DictationEditingSettings {
  if (typeof stored === "string") {
    try {
      return DictationEditingSettings.parse(JSON.parse(stored));
    } catch {
      // A row written by a different version can fall back to the defaults.
    }
  }
  return { enabled: true, model: null, level: "clean", keepHistory: true };
}

export function readDictationEditing(learnerId: string, db: DatabaseSync = getDb()): DictationEditingResponse {
  const rows = db.prepare(`
    SELECT l.dictation_editing_json, p.mode_id, p.instructions
    FROM learners AS l
    LEFT JOIN dictation_editing_prompts AS p ON p.learner_id = l.id
    WHERE l.id = ? AND l.deleted_at IS NULL
  `).all(learnerId);
  const settings = readSettings(rows[0]?.dictation_editing_json);
  const prompts = new Map(rows.map((row) => [row.mode_id, row.instructions]));
  const modes = DictationEditingLevel.options.map((id) => {
    const instructions = prompts.get(id);
    return resolveDictationMode(id, typeof instructions === "string" ? instructions : undefined);
  });
  const level = settings.level === "custom" && !modes.some((mode) => mode.id === "custom" && mode.text)
    ? "clean" : settings.level;
  return { ...settings, level, modes };
}

export function saveDictationEditing(
  learnerId: string, input: DictationEditingRequest, db: DatabaseSync = getDb(),
): DictationEditingResponse {
  const change = DictationEditingRequest.parse(input);
  return immediate((tx) => {
    const previous = readDictationEditing(learnerId, tx);
    const level = change.level ?? previous.level;
    const prompt = change.prompt && resolveDictationMode(change.prompt.id, change.prompt.text);
    const modes = previous.modes.map((mode) => mode.id === prompt?.id ? prompt : mode);
    if (level === "custom" && !modes.some((mode) => mode.id === "custom" && mode.text)) {
      throw new InvalidRequestError();
    }
    const settings = {
      enabled: change.enabled ?? previous.enabled,
      model: change.model === undefined ? previous.model : change.model,
      keepHistory: change.keepHistory ?? previous.keepHistory,
      level,
    };
    const changed = tx.prepare("UPDATE learners SET dictation_editing_json = ? WHERE id = ? AND deleted_at IS NULL")
      .run(JSON.stringify(settings), learnerId);
    if (changed.changes === 0) throw new InvalidRequestError();
    if (prompt?.changed) {
      tx.prepare(`
        INSERT INTO dictation_editing_prompts (learner_id, mode_id, instructions) VALUES (?, ?, ?)
        ON CONFLICT (learner_id, mode_id) DO UPDATE SET instructions = excluded.instructions
      `).run(learnerId, prompt.id, prompt.text);
    } else if (prompt) {
      tx.prepare("DELETE FROM dictation_editing_prompts WHERE learner_id = ? AND mode_id = ?").run(learnerId, prompt.id);
    }
    return { ...settings, modes };
  }, db);
}
