import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../db";
import { clearLearnerSentenceResults } from "../sentence-cache";

export const MODEL_TASKS = ["dictation", "writing", "practice"] as const;
export type ModelTask = (typeof MODEL_TASKS)[number];

export interface ModelChoice {
  provider: string;
  model: string;
}

export interface TaskModelChoice {
  primary: ModelChoice;
  fallback?: ModelChoice;
}

export interface LearnerModelPreferences {
  tasks: Record<ModelTask, TaskModelChoice>;
  // One optional role override, matching the single override control in settings.
  roleOverride?: { role: string; task: ModelTask };
}

const EMPTY_PREFERENCES: LearnerModelPreferences = Object.freeze({
  tasks: {
    dictation: { primary: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" } },
    writing: { primary: { provider: "openrouter", model: "openai/gpt-oss-120b" } },
    practice: { primary: { provider: "openrouter", model: "meta/muse-spark-1.3" } },
  },
});

export function defaultModelPreferences(): LearnerModelPreferences {
  return structuredClone(EMPTY_PREFERENCES);
}

export function readModelPreferences(learnerId: string, db: DatabaseSync = getDb()): LearnerModelPreferences {
  const row = db.prepare("SELECT preferences_json FROM learner_model_preferences WHERE learner_id = ?")
    .get(learnerId);
  if (!row || typeof row.preferences_json !== "string") return defaultModelPreferences();
  try {
    return parsePreferences(JSON.parse(row.preferences_json));
  } catch {
    return defaultModelPreferences();
  }
}

export function hasSavedModelPreferences(learnerId: string, db: DatabaseSync = getDb()): boolean {
  return Boolean(db.prepare("SELECT 1 FROM learner_model_preferences WHERE learner_id = ?").get(learnerId));
}

export function modelSettingsSnapshot(db: DatabaseSync, learnerId: string): string {
  const row = db.prepare("SELECT preferences_json, cache_revision FROM learner_model_preferences WHERE learner_id = ?")
    .get(learnerId);
  return row ? JSON.stringify([row.preferences_json, row.cache_revision]) : "";
}

export function saveModelPreferences(
  learnerId: string,
  input: unknown,
  options: { db?: DatabaseSync; now?: Date } = {},
): LearnerModelPreferences {
  if (!learnerId) throw new TypeError("learnerId is required");
  const preferences = parsePreferences(input);
  const json = JSON.stringify(preferences);
  const db = options.db ?? getDb();
  const updatedAt = (options.now ?? new Date()).toISOString();
  immediate((tx) => {
    if (!tx.prepare("SELECT 1 FROM learners WHERE id = ? AND deleted_at IS NULL").get(learnerId)) {
      throw new TypeError("Learner does not exist");
    }
    clearLearnerSentenceResults(learnerId, tx);
    tx.prepare(`INSERT INTO learner_model_preferences (learner_id, preferences_json, updated_at)
      VALUES (?, ?, ?) ON CONFLICT (learner_id) DO UPDATE SET
      preferences_json = excluded.preferences_json, updated_at = excluded.updated_at,
      cache_revision = learner_model_preferences.cache_revision + 1`)
      .run(learnerId, json, updatedAt);
  }, db);
  return preferences;
}

function parsePreferences(value: unknown): LearnerModelPreferences {
  if (!isRecord(value)) throw new TypeError("Invalid model preferences");
  const tasksValue = value.tasks;
  if (!isRecord(tasksValue)) throw new TypeError("Invalid model preferences");
  const keys = Object.keys(value);
  if (keys.some((key) => key !== "tasks" && key !== "roleOverride")) {
    throw new TypeError("Model preferences may not contain provider credentials");
  }
  const taskKeys = Object.keys(tasksValue);
  if (taskKeys.length !== MODEL_TASKS.length || MODEL_TASKS.some((task) => !Object.hasOwn(tasksValue, task))) {
    throw new TypeError("All model tasks are required");
  }
  const tasks = Object.fromEntries(MODEL_TASKS.map((task) => [task, parseTaskChoice(tasksValue[task])])) as
    Record<ModelTask, TaskModelChoice>;
  let roleOverride: LearnerModelPreferences["roleOverride"];
  if (value.roleOverride !== undefined) {
    if (!isRecord(value.roleOverride) || typeof value.roleOverride.role !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(value.roleOverride.role) ||
      typeof value.roleOverride.task !== "string" || !MODEL_TASKS.includes(value.roleOverride.task as ModelTask) ||
      Object.keys(value.roleOverride).some((key) => key !== "role" && key !== "task")) {
      throw new TypeError("Invalid role override");
    }
    roleOverride = { role: value.roleOverride.role, task: value.roleOverride.task as ModelTask };
  }
  return { tasks, ...(roleOverride ? { roleOverride } : {}) };
}

function parseTaskChoice(value: unknown): TaskModelChoice {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "primary" && key !== "fallback")) {
    throw new TypeError("Invalid task model choice");
  }
  return {
    primary: parseChoice(value.primary),
    ...(value.fallback === undefined ? {} : { fallback: parseChoice(value.fallback) }),
  };
}

function parseChoice(value: unknown): ModelChoice {
  if (!isRecord(value) || Object.keys(value).length !== 2 || typeof value.provider !== "string" ||
    typeof value.model !== "string" || !/^[a-z][a-z0-9_-]{0,31}$/.test(value.provider) ||
    !/^[A-Za-z0-9@._:/-]{1,160}$/.test(value.model)) {
    throw new TypeError("Invalid model choice");
  }
  return { provider: value.provider, model: value.model };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
