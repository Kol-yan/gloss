import type { DatabaseSync } from "node:sqlite";
import type { DictationEditingLevel } from "@/shared/contracts";
import type { AppConfig } from "../config";
import { getConfig, isEmbeddedLocalModeActive } from "../config";
import { getDb } from "../db/connection";
import { runImmediate } from "../db/transaction";
import { readDictationEditing } from "./settings";

export interface DictationHistoryEntry {
  recordingId: string;
  rawText: string;
  finalText: string;
  level: DictationEditingLevel;
  createdAt: string;
}

export interface SaveDictationHistoryInput {
  learnerId: string;
  recordingId: string;
  rawText: string;
  finalText: string;
  level: DictationEditingLevel;
  textEpoch: number;
}

export function saveDictationHistory(
  input: SaveDictationHistoryInput,
  options: { db?: DatabaseSync; config?: AppConfig; now?: number } = {},
): boolean {
  const db = options.db ?? getDb();
  const config = options.config ?? getConfig();
  if (!isEmbeddedLocalModeActive(config) || !input.recordingId.trim() || !input.rawText.trim()) return false;

  const now = options.now ?? Date.now();
  const createdAt = new Date(now).toISOString();
  return runImmediate(db, (tx) => {
    const learner = tx.prepare(
      "SELECT text_epoch FROM learners WHERE id = ? AND deleted_at IS NULL",
    ).get(input.learnerId) as { text_epoch: number } | undefined;
    if (!learner || Number(learner.text_epoch) !== input.textEpoch) return false;
    if (!readDictationEditing(input.learnerId, tx).keepHistory) return false;

    const inserted = tx.prepare(`
      INSERT INTO dictation_history
        (learner_id, recording_id, raw_text, final_text, level, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (learner_id, recording_id) DO NOTHING
    `).run(input.learnerId, input.recordingId, input.rawText, input.finalText, input.level, createdAt);
    return Number(inserted.changes) === 1;
  });
}

export function readDictationHistory(
  learnerId: string,
  options: { db?: DatabaseSync } = {},
): DictationHistoryEntry[] {
  const db = options.db ?? getDb();
  return db.prepare(`
    SELECT h.recording_id AS recordingId, h.raw_text AS rawText,
      h.final_text AS finalText, h.level, h.created_at AS createdAt
    FROM dictation_history AS h
    JOIN learners AS l ON l.id = h.learner_id AND l.deleted_at IS NULL
    WHERE h.learner_id = ?
    ORDER BY h.created_at DESC, h.recording_id
  `).all(learnerId) as unknown as DictationHistoryEntry[];
}
