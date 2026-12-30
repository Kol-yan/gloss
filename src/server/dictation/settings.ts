import type { DatabaseSync } from "node:sqlite";
import { DictationEditingLevel, DictationEditingRequest, DictationEditingSettings, type DictationEditingResponse } from "@/shared/contracts";
import { getDb, immediate } from "../db";
import { getConfig } from "../config";
import { InvalidRequestError } from "../errors";
import {
  browserKeyRouteAccess, providerAccessForLearner, resolveProviderAccess, usesBrowserKey, type ProviderAccess,
} from "../models/access";
import { selectDictationCleanupRoute } from "../models/dispatch";
import { resolveDictationMode } from "./cleanup-guard";

/** `chosen`: the person set the switch. Until then editing follows the model. */
type StoredSettings = DictationEditingSettings & { chosen: boolean };

function readSettings(stored: unknown): StoredSettings {
  if (typeof stored === "string") {
    try {
      const value: unknown = JSON.parse(stored);
      const settings = DictationEditingSettings.parse(value);
      // Rows without the mark: "on" was the default and went along with every
      // other change, so it is no choice. "off" only ever came from the switch.
      const marked = (value as { enabledChosen?: unknown }).enabledChosen === true;
      return { ...settings, chosen: marked || !settings.enabled };
    } catch {
      // A row written by a different version can fall back to the defaults.
    }
  }
  return { enabled: true, model: null, level: "clean", keepHistory: true, chosen: false };
}

type Access = ProviderAccess | (() => ProviderAccess);

/** Whether a text model can edit the dictation now: the one chosen for it, or
 * the Writing one. `access` is what the request at hand may use; without it the
 * saved keys count. Sends nothing. */
function hasEditingModel(
  learnerId: string, model: DictationEditingSettings["model"], db: DatabaseSync, access?: Access,
): boolean {
  try {
    const usable = access ? resolveProviderAccess(learnerId, typeof access === "function" ? access() : access, db)
      : usesBrowserKey(learnerId, { db }) ? browserKeyRouteAccess(learnerId, db)
        : providerAccessForLearner({ id: learnerId }, { db });
    selectDictationCleanupRoute(usable, getConfig(), db, model);
    return true;
  } catch {
    return false;
  }
}

/** The settings as they act now: an untouched switch is on while there is a
 * text model and off while there is none. */
export function readDictationEditing(
  learnerId: string, db: DatabaseSync = getDb(), access?: Access,
): DictationEditingResponse {
  const { chosen, ...settings } = readStored(learnerId, db);
  return { ...settings, enabled: chosen ? settings.enabled : hasEditingModel(learnerId, settings.model, db, access) };
}

export function keepsDictationHistory(learnerId: string, db: DatabaseSync = getDb()): boolean {
  return readStored(learnerId, db).keepHistory;
}

function readStored(learnerId: string, db: DatabaseSync): StoredSettings & Pick<DictationEditingResponse, "modes"> {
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
  immediate((tx) => {
    const previous = readStored(learnerId, tx);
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
      ...(previous.chosen || change.enabled !== undefined ? { enabledChosen: true } : {}),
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
  }, db);
  return readDictationEditing(learnerId, db);
}
