import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { getDb, immediate } from "../db";
import { defaultTaskForRole, type ModelTask } from "./roles";

// Every learner has a choice for these. "answers" follows "practice" until it
// gets its own.
export const MODEL_TASKS = ["dictation", "writing", "practice"] as const;
export const ALL_MODEL_TASKS = [...MODEL_TASKS, "answers"] as const satisfies readonly ModelTask[];
export type { ModelTask };

export interface ModelChoice {
  provider: string;
  model: string;
}

export interface TaskModelChoice {
  primary: ModelChoice;
  fallback?: ModelChoice;
}

export interface LearnerModelPreferences {
  tasks: Record<(typeof MODEL_TASKS)[number], TaskModelChoice> & { answers?: TaskModelChoice };
  // One optional role override, matching the single override control in settings.
  roleOverride?: { role: string; task: ModelTask };
}

// Writing and Practice start on the same pair; Answers follows Practice.
const TEXT_DEFAULT: TaskModelChoice = {
  primary: { provider: "openrouter", model: "meta/muse-ember-1.1" },
  fallback: { provider: "openrouter", model: "openai/gpt-oss-120b" },
};

const EMPTY_PREFERENCES: LearnerModelPreferences = Object.freeze({
  tasks: {
    dictation: { primary: { provider: "openrouter", model: "meta/muse-voice-transcribe-1.0" } },
    writing: TEXT_DEFAULT,
    practice: TEXT_DEFAULT,
  },
});

// A model that a newer one of the same provider and kind has replaced. A saved
// choice of the old one becomes the new one wherever it is read.
const SUCCESSORS: Readonly<Record<string, string>> = {
  "vercel:microsoft/mai-transcribe-2": "microsoft/mai-transcribe-2.5",
};

export function choiceForTask(preferences: LearnerModelPreferences, task: ModelTask): TaskModelChoice {
  return task === "answers" ? preferences.tasks.answers ?? preferences.tasks.practice : preferences.tasks[task];
}

export function defaultModelPreferences(): LearnerModelPreferences {
  return structuredClone(EMPTY_PREFERENCES);
}

export function readModelPreferences(learnerId: string, db: DatabaseSync = getDb()): LearnerModelPreferences {
  return parseStoredPreferences(readPreferencesJson(db, learnerId)) ?? defaultModelPreferences();
}

export function readPreferencesJson(db: DatabaseSync, learnerId: string): string | null {
  const row = db.prepare("SELECT preferences_json FROM learner_model_preferences WHERE learner_id = ?")
    .get(learnerId);
  return typeof row?.preferences_json === "string" ? row.preferences_json : null;
}

function parseStoredPreferences(preferencesJson: string | null): LearnerModelPreferences | null {
  if (preferencesJson === null) return null;
  try {
    return parsePreferences(JSON.parse(preferencesJson));
  } catch {
    return null;
  }
}

export function hasSavedModelPreferences(learnerId: string, db: DatabaseSync = getDb()): boolean {
  return Boolean(db.prepare("SELECT 1 FROM learner_model_preferences WHERE learner_id = ?").get(learnerId));
}

export function taskSettingsSnapshot(preferencesJson: string | null, role: string): string {
  const preferences = parseStoredPreferences(preferencesJson) ??
    (preferencesJson === null ? null : defaultModelPreferences());
  const override = preferences?.roleOverride;
  const task = override?.role === role ? override.task : defaultTaskForRole(role);
  const choice = preferences ? choiceForTask(preferences, task) : undefined;
  return createHash("sha256")
    .update(JSON.stringify([task, choice?.primary ?? null, choice?.fallback ?? null]))
    .digest("hex");
}

export function legacyModelSettingsSnapshot(row: {
  has_preferences: number;
  preferences_json: string | null;
  cache_revision: number | null;
}): string {
  return row.has_preferences === 1 ? JSON.stringify([row.preferences_json, row.cache_revision]) : "";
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
    const stored = parseStoredPreferences(readPreferencesJson(tx, learnerId));
    if (stored && JSON.stringify(stored) === json) return;
    tx.prepare(`INSERT INTO learner_model_preferences (learner_id, preferences_json, updated_at)
      VALUES (?, ?, ?) ON CONFLICT (learner_id) DO UPDATE SET
      preferences_json = excluded.preferences_json, updated_at = excluded.updated_at`)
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
  if (taskKeys.some((key) => !(ALL_MODEL_TASKS as readonly string[]).includes(key)) || MODEL_TASKS.some((task) => !Object.hasOwn(tasksValue, task))) {
    throw new TypeError("All model tasks are required");
  }
  const tasks = Object.fromEntries(ALL_MODEL_TASKS.filter((task) => tasksValue[task] !== undefined)
    .map((task) => [task, parseTaskChoice(tasksValue[task])])) as LearnerModelPreferences["tasks"];
  let roleOverride: LearnerModelPreferences["roleOverride"];
  if (value.roleOverride !== undefined) {
    if (!isRecord(value.roleOverride) || typeof value.roleOverride.role !== "string" ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(value.roleOverride.role) ||
      typeof value.roleOverride.task !== "string" || !ALL_MODEL_TASKS.includes(value.roleOverride.task as ModelTask) ||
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
  return { provider: value.provider, model: SUCCESSORS[`${value.provider}:${value.model}`] ?? value.model };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
