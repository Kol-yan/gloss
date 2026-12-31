// Asks the engine about the models on this Mac, sends what the person clicks,
// and asks again while something is under way.
import type { BuiltinModelAction, BuiltinModelsView, ModelStorage } from "../../src/shared/contracts";
import { aiApi } from "./ai-api";
import { errorMessage } from "./bridge";
import { macModelsAtWork, type MacModelsUi } from "./mac-models";

const AT_WORK_MS = 1_000;
// A disk can go and come back at any time, and nothing else tells the window.
const DISK_MS = 3_000;
// The first seconds of a download say little about its speed.
const SPEED_AFTER_MS = 4_000;

export interface MacModelsHost {
  /** Whether the page with these models is open. */
  watching(): boolean;
  /** "progress": only numbers moved. */
  changed(what: "all" | "progress"): void;
}

export interface MacModels {
  /** Undefined until the engine answered once; null when it has none. */
  view(): BuiltinModelsView | null | undefined;
  ui: MacModelsUi;
  load(): Promise<void>;
  /** The answer is an error sentence, or null. */
  act(action: BuiltinModelAction, busy?: string): Promise<string | null>;
  chooseFolder(): Promise<{ storage: ModelStorage | null } | { error: string }>;
}

// Everything but the numbers that move by themselves.
function shape(view: BuiltinModelsView | null | undefined): string {
  return JSON.stringify(view, (key, value: unknown) => ["bytes", "usedBytes", "freeBytes", "requiredDiskBytes"].includes(key) ? undefined : value);
}

export function createMacModels(host: MacModelsHost): MacModels {
  let view: BuiltinModelsView | null | undefined;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let start: { id: string; bytes: number; at: number } | null = null;
  const busy = new Map<string, string>();
  const errors = new Map<string, string>();
  const ui = { busy, errors, secondsLeft: null as number | null };

  function measure(): void {
    const model = view?.models.find((item) => item.download.state === "downloading");
    ui.secondsLeft = null;
    if (!model) { start = null; return; }
    const { bytes } = model.download;
    if (start?.id !== model.id || bytes < start.bytes) { start = { id: model.id, bytes, at: Date.now() }; return; }
    const passed = Date.now() - start.at;
    if (passed >= SPEED_AFTER_MS && bytes > start.bytes) {
      ui.secondsLeft = (model.bytes - bytes) / ((bytes - start.bytes) / passed) / 1_000;
    }
  }

  function schedule(): void {
    clearTimeout(timer);
    if (!view?.supported || !host.watching()) return;
    // The default folder is always there, so it is not asked about again.
    const folder = view.storage?.folder;
    const mayChange = !folder?.isDefault || folder.state !== "ready";
    const delay = macModelsAtWork(view) ? AT_WORK_MS : mayChange ? DISK_MS : null;
    if (delay !== null) timer = setTimeout(() => { if (host.watching()) void load(); }, delay);
  }

  async function load(): Promise<void> {
    const mine = ++revision;
    let next: BuiltinModelsView | null;
    try {
      next = await aiApi.builtinModels();
    } catch {
      // What was on the screen stays; a page that never had an answer goes on
      // without these models.
      next = view ?? null;
    }
    if (mine !== revision) return;
    const before = shape(view);
    view = next;
    measure();
    host.changed(shape(view) === before ? "progress" : "all");
    schedule();
  }

  async function act(action: BuiltinModelAction, words?: string): Promise<string | null> {
    const id = "modelId" in action ? action.modelId : null;
    // A row takes one click at a time.
    if (id && busy.has(id)) return null;
    let failure: string | null = null;
    if (id) errors.delete(id);
    if (id && words) { busy.set(id, words); host.changed("all"); }
    try {
      await aiApi.builtinModelAction(action);
    } catch (error) {
      failure = errorMessage(error);
    }
    if (id) {
      busy.delete(id);
      if (failure) errors.set(id, failure);
    }
    await load();
    host.changed("all");
    return failure;
  }

  return {
    view: () => view,
    ui,
    load,
    act,
    async chooseFolder() {
      try {
        const storage = await aiApi.chooseModelFolder();
        if (storage) { errors.clear(); await load(); }
        return { storage };
      } catch (error) {
        return { error: errorMessage(error) };
      }
    },
  };
}
