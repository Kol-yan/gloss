import type { DatabaseSync } from "node:sqlite";
import { legacyModelSettingsSnapshot, readPreferencesJson, taskSettingsSnapshot } from "../models/settings";
import { sentenceContext, type SentenceContextParts } from "./index";

const SENTENCE_CONTEXT_VERSION = 2;

export function sentenceContexts(
  db: DatabaseSync,
  learnerId: string,
  role: string,
  byok: boolean,
  route: Pick<SentenceContextParts, "provider" | "model" | "mode">,
  extra: readonly unknown[],
  // The same inputs for the prompt before this one, whose answers are still read.
  previousExtra?: readonly unknown[],
) {
  const settingsFor = (preferencesJson: string | null) => byok ? taskSettingsSnapshot(preferencesJson, role) : null;
  const currentSettings = () => settingsFor(byok ? readPreferencesJson(db, learnerId) : null);
  const settings = currentSettings();
  const contextOf = (inputs: readonly unknown[]) => sentenceContext({
    ...route, version: SENTENCE_CONTEXT_VERSION, extra: JSON.stringify([...inputs, settings]),
  });

  const frozen = db.prepare(`SELECT has_preferences, preferences_json, cache_revision
    FROM sentence_memory_legacy WHERE learner_id = ?`).get(learnerId) as
    Parameters<typeof legacyModelSettingsSnapshot>[0] | undefined;
  // The old route can look identical after a fallback change. Match the task
  // settings first so that only the original settings can claim an old answer.
  const legacyContextOf = (inputs: readonly unknown[]) => frozen && settingsFor(frozen.has_preferences ? frozen.preferences_json : null) === settings
    ? sentenceContext({
      ...route, version: 1, extra: JSON.stringify([...inputs, byok ? legacyModelSettingsSnapshot(frozen) : null]),
    })
    : undefined;
  const pair = (inputs: readonly unknown[]) => ({ context: contextOf(inputs), legacyContext: legacyContextOf(inputs) });
  return { ...pair(extra), previous: previousExtra && pair(previousExtra), stillCurrent: () => currentSettings() === settings };
}
