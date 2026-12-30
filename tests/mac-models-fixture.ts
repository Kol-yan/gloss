// The models on this Mac as the engine reports them, in any state, and an
// engine in memory that answers what the settings window asks of it.
import type { BuiltinModelAction, BuiltinModelsView, BuiltinModelView, ModelFolderChange, ModelStorage } from "@/shared/contracts";

export const QWEN = "qwen3.5-4b";
export const GEMMA = "gemma-4-e2b";
const QWEN_BYTES = 3_032_091_584;
const GEMMA_BYTES = 3_349_516_256;

type ModelChange = Partial<BuiltinModelView>;
export interface MacSetup {
  recommended?: string;
  qwen?: ModelChange;
  gemma?: ModelChange;
  folder?: Partial<ModelStorage["folder"]>;
  change?: Partial<ModelFolderChange> | null;
  supported?: boolean;
}

const row = (id: string, name: string, label: string, bytes: number, change: ModelChange = {}): BuiltinModelView => ({
  id, name, label, bytes, memoryBytes: 3_400_000_000, license: "Apache-2.0", task: "writing", selected: false, canDownload: true,
  requiredDiskBytes: bytes + 2_000_000_000, download: { state: "missing", bytes: 0 }, ...change,
});

export const ready = (bytes = QWEN_BYTES): ModelChange => ({ download: { state: "ready", bytes } });

export function moving(change: Partial<ModelFolderChange> = {}): ModelFolderChange {
  return { id: "5f0c7f5e-2f3a-4b52-9c0a-3f1f2f7f8a11", state: "proposed", path: "/Studio SSD/gloss models", name: "gloss models",
    volumeName: "Studio SSD", models: 2, totalBytes: QWEN_BYTES + GEMMA_BYTES, bytes: 0, ...change };
}

export function macModels(setup: MacSetup = {}): BuiltinModelsView {
  if (setup.supported === false) return { supported: false, recommendedId: null, idleMinutes: 15, models: [] };
  const models = [row(QWEN, "Qwen3.5 4B", "More thorough", QWEN_BYTES, setup.qwen), row(GEMMA, "Gemma 4 E2B", "Faster, lighter", GEMMA_BYTES, setup.gemma)];
  const view: BuiltinModelsView = {
    supported: true, recommendedId: setup.recommended ?? QWEN, idleMinutes: 15, models,
    storage: {
      folder: { path: "/gloss/models", name: "models", volumeName: "Macintosh HD", isDefault: true,
        state: "ready", freeBytes: 412_000_000_000, ...setup.folder },
      usedBytes: 0, downloaded: [], change: setup.change ? moving(setup.change) : null,
    },
  };
  return counted(view);
}

function counted(view: BuiltinModelsView): BuiltinModelsView {
  const storage = view.storage!;
  storage.usedBytes = view.models.reduce((sum, model) => sum + model.download.bytes, 0);
  storage.downloaded = view.models.filter((model) => model.download.state === "ready")
    .map(({ id, name, bytes }) => ({ id, name, task: "writing", bytes }));
  for (const model of view.models) {
    if (model.selected) model.afterDelete ??= "Writing will have no AI model. Spelling and basic grammar checks still work.";
    else delete model.afterDelete;
  }
  return view;
}

export interface MacEngine {
  view: BuiltinModelsView;
  actions: BuiltinModelAction[];
  /** The next action fails with this sentence. */
  failure: string | null;
  /** What the folder panel answers: a change to ask about, or a new folder. */
  panel: (() => void) | null;
  act(action: BuiltinModelAction): void;
  selected(): string | null;
}

export function macEngine(setup: MacSetup): MacEngine {
  const engine: MacEngine = {
    view: macModels(setup), actions: [], failure: null, panel: null,
    selected: () => engine.view.models.find((model) => model.selected)?.id ?? null,
    act(action) {
      engine.actions.push(action);
      if (engine.failure) {
        const { failure } = engine;
        engine.failure = null;
        throw new Error(failure);
      }
      const { view } = engine;
      const model = "modelId" in action ? view.models.find((item) => item.id === action.modelId)! : null;
      if (action.action === "download") model!.download = { state: "downloading", bytes: model!.download.bytes };
      if (action.action === "pause") model!.download = { state: "paused", bytes: model!.download.bytes };
      if (action.action === "select") for (const item of view.models) item.selected = item === model;
      if (action.action === "retry") delete model!.stopped;
      if (action.action === "delete") Object.assign(model!, { selected: false, download: { state: "missing", bytes: 0 } });
      if (action.action === "cancel-move") view.storage!.change = null;
      if (action.action === "move-models") Object.assign(view.storage!.change!, { state: "copying" });
      if (action.action === "use-default-folder") Object.assign(view.storage!.folder, { isDefault: true, name: "models", volumeName: "Macintosh HD" });
      counted(view);
    },
  };
  return engine;
}
