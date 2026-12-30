import { embeddedLocalLearnerId } from "@/server/auth/embedded-local-state";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db";
import { buildSettingsView } from "../screen";
import { defaultModelPreferences, readModelPreferences, saveModelPreferences, type TaskModelChoice } from "../settings";
import { BUILTIN_MODELS, BUILTIN_PROVIDER } from "./catalog";

// The fallback the person set stays: it checks the text while the disk with
// the model is away. One without its key is dropped, so that adding a key later
// never turns on a fallback nobody chose.
export function selectBuiltinModel(learnerId: string, modelId: string): void {
  const { backup } = buildSettingsView(learnerId).tasks.writing;
  saveWriting(learnerId, {
    primary: { provider: BUILTIN_PROVIDER, model: modelId }, ...(backup ? { fallback: backup } : {}),
  });
}

/** A downloaded model starts to work by itself only for a person without any
 * other model for Writing. */
export function selectBuiltinModelIfAlone(modelId: string): boolean {
  const learnerId = embeddedLocalLearnerId(getDb(), getConfig());
  if (!learnerId || buildSettingsView(learnerId).tasks.writing.selected) return false;
  selectBuiltinModel(learnerId, modelId);
  return true;
}

export function writingHasNoModel(learnerId: string): boolean {
  return !buildSettingsView(learnerId).tasks.writing.selected;
}

const looking = new Set<string>();

/** Reads a model that was found in the folder and not downloaded by this engine,
 * then puts it to work as a download does. Many can ask; the file is read once. */
export function chooseFoundModel(id: string, verify: () => Promise<string | null>): void {
  if (looking.has(id)) return;
  looking.add(id);
  void verify().then((path) => { if (path) selectBuiltinModelIfAlone(id); })
    .catch(() => console.warn("[gloss] a found model was not chosen"))
    .finally(() => looking.delete(id));
}

export interface WritingAfterDelete {
  choice: TaskModelChoice;
  message: string;
}

/** What Writing uses once its chosen model is deleted: another downloaded
 * model, the fallback, a model of a connected provider, or none. */
export function writingWithout(learnerId: string, modelId: string, downloaded: readonly string[]): WritingAfterDelete {
  const { backup, models } = buildSettingsView(learnerId).tasks.writing;
  const local = BUILTIN_MODELS.find(({ id }) => id !== modelId && downloaded.includes(id));
  if (local) {
    return {
      choice: { primary: { provider: BUILTIN_PROVIDER, model: local.id }, ...(backup ? { fallback: backup } : {}) },
      message: `Writing will use ${local.name} instead.`,
    };
  }
  const next = backup ?? models[0];
  if (next) {
    const known = models.find((model) => model.provider === next.provider && model.model === next.model);
    return {
      choice: { primary: { provider: next.provider, model: next.model } },
      message: known ? `Writing will use ${known.name} from ${known.providerName} instead.` : "Writing will use your fallback instead.",
    };
  }
  return {
    choice: defaultModelPreferences().tasks.writing,
    message: "Writing will have no AI model. Spelling and basic grammar checks still work.",
  };
}

export function saveWriting(learnerId: string, choice: TaskModelChoice): void {
  const preferences = readModelPreferences(learnerId);
  preferences.tasks.writing = choice;
  saveModelPreferences(learnerId, preferences);
}
