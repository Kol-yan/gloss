import type { AiChoice } from "../../src/shared/ai-settings";
import type { DictationEditingLevel, DictationEditingRequest, DictationEditingResponse } from "../../src/shared/contracts";
import { aiApi } from "./ai-api";

export type DictationSettingsState = Pick<DictationEditingResponse, "enabled" | "model" | "modelCheck">;

export interface DictationSettingsController {
  load(): Promise<void>;
  saveModel(model: AiChoice | null): Promise<boolean>;
}

export interface DictationSettingsOptions {
  onStateChange?: (state: DictationSettingsState) => void;
}

type DictationState = DictationEditingResponse;
type ErrorRow = "enabled" | "history" | "level";

const MODE_LABELS: Record<DictationEditingLevel, string> = {
  clean: "Clean up",
  grammar: "Fix grammar",
  rephrase: "Rephrase",
  custom: "Custom",
};

const EXAMPLES: Partial<Record<DictationEditingLevel, string>> = {
  clean: "So yesterday I go to the shop and I buy there some bread.",
  grammar: "So yesterday I went to the shop and I bought some bread there.",
  rephrase: "Yesterday I bought some bread at the shop.",
};

const SAVE_ERROR = "Could not save this setting. Try again.";
const LOAD_ERROR = "Could not load dictation settings. Try again.";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing Dictation setting: ${id}`);
  return found as T;
}

function sameChoice(left: AiChoice | null, right: AiChoice | null): boolean {
  return left?.provider === right?.provider && left?.model === right?.model;
}

export function createDictationSettings(options: DictationSettingsOptions = {}): DictationSettingsController {
  const enabled = element<HTMLInputElement>("dictation-edit-enabled");
  const details = element<HTMLElement>("dictation-editing-details");
  const modelHost = element<HTMLElement>("dictation-models");
  const history = element<HTMLInputElement>("dictation-keep-history");
  const example = element<HTMLElement>("dictation-example");
  const exampleResult = element<HTMLElement>("dictation-example-result");
  const promptPreview = element<HTMLElement>("dictation-prompt-preview");
  const editPrompt = element<HTMLButtonElement>("dictation-edit-prompt");
  const promptDialog = element<HTMLDialogElement>("dictation-prompt-dialog");
  const promptTitle = element<HTMLElement>("dictation-prompt-title");
  const promptText = element<HTMLTextAreaElement>("dictation-prompt-text");
  const promptProblem = element<HTMLElement>("dictation-prompt-problem");
  const promptReset = element<HTMLButtonElement>("dictation-prompt-reset");
  const promptSave = element<HTMLButtonElement>("dictation-prompt-save");
  const promptCancel = element<HTMLButtonElement>("dictation-prompt-cancel");
  const promptClose = element<HTMLButtonElement>("dictation-prompt-close");
  const discardConfirmation = element<HTMLElement>("dictation-discard-confirm");
  const keepEditing = element<HTMLButtonElement>("dictation-keep-editing");
  const discard = element<HTMLButtonElement>("dictation-discard");
  const loadProblem = element<HTMLElement>("dictation-load-problem");
  const loadMessage = element<HTMLElement>("dictation-load-message");
  const loadRetry = element<HTMLButtonElement>("dictation-load-retry");
  const historyLoadProblem = element<HTMLElement>("dictation-history-load-problem");
  const historyLoadMessage = element<HTMLElement>("dictation-history-load-message");
  const historyLoadRetry = element<HTMLButtonElement>("dictation-history-load-retry");
  const radios = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="dictation-level"]'));
  const problems: Record<ErrorRow, HTMLElement> = {
    enabled: element("dictation-enabled-problem"),
    history: element("dictation-history-problem"),
    level: element("dictation-editing-problem"),
  };

  let state: DictationState | null = null;
  let mutationTail: Promise<unknown> = Promise.resolve();
  let pendingWrites = 0;
  let pendingLevelWrites = 0;
  let loadPending = false;
  let promptMode: DictationEditingLevel | null = null;
  let promptBaseline = "";
  let promptDefault: string | null = null;
  let promptSelectsCustom = false;
  let promptSaveFailed = false;
  let promptSaving = false;
  let promptReturnFocus: HTMLElement | null = null;
  let backdropPointerStarted = false;
  let backdropPointerReleasedOutside = false;
  let modeFocusReturn: HTMLInputElement | null = null;
  let modeFocusMoved = false;

  document.addEventListener("focusin", (event) => {
    if (pendingLevelWrites === 0 || !modeFocusReturn) return;
    const target = event.target;
    if (target !== document.body && !radios.includes(target as HTMLInputElement)) modeFocusMoved = true;
  });

  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutationTail.then(operation, operation);
    mutationTail = result.then(() => undefined, () => undefined);
    return result;
  }

  function notify(response: DictationState) {
    try {
      options.onStateChange?.({
        enabled: response.enabled,
        model: response.model,
        ...(response.modelCheck ? { modelCheck: response.modelCheck } : {}),
      });
    } catch {
      // Host rendering cannot turn a completed settings write into a failed save.
    }
  }

  function showProblem(row: ErrorRow, message: string | null) {
    problems[row].textContent = message ?? "";
    problems[row].hidden = !message;
  }

  function mode(id: DictationEditingLevel): DictationState["modes"][number] | undefined {
    return state?.modes.find((item) => item.id === id);
  }

  function selectedRadio(id: DictationEditingLevel): HTMLInputElement | undefined {
    return radios.find((radio) => radio.value === id);
  }

  function syncControls() {
    const unloaded = !state;
    enabled.disabled = unloaded;
    history.disabled = unloaded;
    const modePending = pendingLevelWrites > 0;
    editPrompt.disabled = unloaded || !state?.enabled || modePending;
    modelHost.hidden = unloaded || !state?.enabled;
    for (const radio of radios) radio.disabled = unloaded || !state?.enabled || modePending;
  }

  function restoreModeFocus() {
    const restore = modeFocusReturn;
    const moved = modeFocusMoved;
    modeFocusReturn = null;
    modeFocusMoved = false;
    if (!restore || moved) return;
    requestAnimationFrame(() => selectedRadio(state?.level ?? "clean")?.focus());
  }

  function renderState() {
    syncControls();
    if (!state) return;
    enabled.checked = state.enabled;
    history.checked = state.keepHistory;
    details.hidden = !state.enabled;
    for (const radio of radios) radio.checked = radio.value === state.level;

    const selected = mode(state.level);
    if (!selected) return;
    const useExample = selected.id !== "custom" && !selected.changed;
    example.hidden = !useExample;
    promptPreview.hidden = useExample;
    if (useExample) {
      exampleResult.textContent = EXAMPLES[selected.id] ?? EXAMPLES.clean ?? "";
    } else {
      promptPreview.textContent = selected.text;
    }
  }

  async function savePartial(patch: DictationEditingRequest, row: ErrorRow | null): Promise<boolean> {
    pendingWrites += 1;
    if (patch.level !== undefined) {
      if (pendingLevelWrites === 0) {
        const active = document.activeElement as HTMLInputElement | null;
        modeFocusReturn = active && radios.includes(active) ? active : null;
        modeFocusMoved = false;
      }
      pendingLevelWrites += 1;
      syncControls();
    }
    if (row) showProblem(row, null);
    return serial(async () => {
      try {
        state = await aiApi.saveDictationEditing(patch);
        notify(state);
        return true;
      } catch {
        if (row) showProblem(row, SAVE_ERROR);
        return false;
      } finally {
        pendingWrites -= 1;
        if (patch.level !== undefined) pendingLevelWrites -= 1;
        if (pendingWrites === 0) renderState();
        else syncControls();
        if (patch.level !== undefined && pendingLevelWrites === 0) restoreModeFocus();
      }
    });
  }

  function isPromptDirty(): boolean {
    return promptText.value !== promptBaseline || promptSaveFailed;
  }

  function syncPromptButtons() {
    promptText.readOnly = promptSaving;
    promptDialog.setAttribute("aria-busy", String(promptSaving));
    promptSave.disabled = promptSaving || (promptMode === "custom" && promptText.value.trim().length === 0);
    promptReset.disabled = promptSaving || promptDefault === null || promptText.value === promptDefault;
    promptCancel.disabled = promptSaving;
    promptClose.disabled = promptSaving;
  }

  function hideDiscardConfirmation() {
    discardConfirmation.hidden = true;
  }

  // The field is as tall as its text, up to the room the window has (CSS).
  function fitPromptField() {
    promptText.style.height = "auto";
    promptText.style.height = `${promptText.scrollHeight + promptText.offsetHeight - promptText.clientHeight}px`;
  }

  function focusPromptStart() {
    promptText.focus();
    promptText.setSelectionRange(0, 0);
    promptText.scrollTop = 0;
  }

  function finishPrompt(discardDraft: boolean) {
    hideDiscardConfirmation();
    promptDialog.close();
    const restore = promptReturnFocus;
    promptReturnFocus = null;
    promptMode = null;
    promptSaveFailed = false;
    if (discardDraft) promptProblem.textContent = "";
    requestAnimationFrame(() => {
      if (restore?.isConnected && !restore.closest("[hidden]")) restore.focus();
    });
  }

  function requestPromptClose() {
    if (promptSaving) return;
    if (isPromptDirty()) {
      discardConfirmation.hidden = false;
      keepEditing.focus();
      return;
    }
    finishPrompt(true);
  }

  function openPrompt(id: DictationEditingLevel, returnFocus: HTMLElement, seedText?: string, selectCustom = false) {
    const current = mode(id);
    const text = seedText ?? current?.text ?? "";
    promptMode = id;
    promptBaseline = text;
    promptDefault = current?.defaultText ?? null;
    promptSelectsCustom = selectCustom;
    promptSaveFailed = false;
    promptSaving = false;
    promptReturnFocus = returnFocus;
    promptTitle.textContent = `${MODE_LABELS[id]} prompt`;
    promptText.value = text;
    promptProblem.textContent = "";
    promptReset.hidden = promptDefault === null;
    hideDiscardConfirmation();
    syncPromptButtons();
    promptDialog.showModal();
    fitPromptField();
    focusPromptStart();
  }

  async function savePrompt() {
    if (!promptMode || promptSaving || promptSave.disabled) return;
    const selectedMode = promptMode;
    const text = promptText.value;
    const selectingCustom = promptSelectsCustom;
    const current = mode(selectedMode);
    const changed = text !== (current?.text ?? "");
    if (!changed && !selectingCustom) {
      finishPrompt(false);
      return;
    }

    const patch: DictationEditingRequest = {
      prompt: { id: selectedMode, text },
      ...(selectingCustom ? { level: "custom" as const } : {}),
    };
    promptSaving = true;
    syncPromptButtons();
    promptProblem.textContent = "";
    const saved = await savePartial(patch, null);
    promptSaving = false;
    if (!saved) {
      promptSaveFailed = true;
      promptProblem.textContent = "Your prompt was not saved. Try again.";
      syncPromptButtons();
      return;
    }

    if (selectingCustom) promptReturnFocus = selectedRadio("custom") ?? editPrompt;
    promptSelectsCustom = false;
    finishPrompt(false);
  }

  enabled.addEventListener("change", () => {
    if (!enabled.checked) {
      details.hidden = true;
      modelHost.hidden = true;
    }
    void savePartial({ enabled: enabled.checked }, "enabled");
  });

  history.addEventListener("change", () => {
    void savePartial({ keepHistory: history.checked }, "history");
  });

  for (const radio of radios) {
    radio.addEventListener("change", () => {
      if (!radio.checked || !state) return;
      const chosen = radio.value as DictationEditingLevel;
      if (chosen === "custom") {
        const custom = mode("custom");
        if (!custom?.text) {
          const previous = state.level;
          renderState();
          const seed = mode(previous)?.text ?? "";
          openPrompt("custom", selectedRadio(previous) ?? editPrompt, seed, true);
          return;
        }
      }
      void savePartial({ level: chosen }, "level");
    });
  }

  editPrompt.addEventListener("click", () => {
    if (!state?.enabled || pendingLevelWrites > 0) return;
    openPrompt(state.level, editPrompt);
  });

  promptText.addEventListener("input", () => {
    if (promptSaving) return;
    promptProblem.textContent = "";
    syncPromptButtons();
  });

  promptReset.addEventListener("click", () => {
    if (promptSaving || promptDefault === null) return;
    promptText.value = promptDefault;
    fitPromptField();
    promptProblem.textContent = "";
    syncPromptButtons();
    focusPromptStart();
  });

  promptSave.addEventListener("click", () => void savePrompt());
  promptCancel.addEventListener("click", requestPromptClose);
  promptClose.addEventListener("click", requestPromptClose);

  promptDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (promptSaving) return;
    if (!discardConfirmation.hidden) {
      hideDiscardConfirmation();
      promptText.focus();
    } else {
      requestPromptClose();
    }
  });

  promptDialog.addEventListener("pointerdown", (event) => {
    backdropPointerStarted = event.target === promptDialog;
    backdropPointerReleasedOutside = false;
  });

  promptDialog.addEventListener("pointerup", (event) => {
    backdropPointerReleasedOutside = backdropPointerStarted && event.target === promptDialog;
  });

  promptDialog.addEventListener("pointercancel", () => {
    backdropPointerStarted = false;
    backdropPointerReleasedOutside = false;
  });

  promptDialog.addEventListener("click", (event) => {
    const clickedOutside = backdropPointerStarted && backdropPointerReleasedOutside && event.target === promptDialog;
    backdropPointerStarted = false;
    backdropPointerReleasedOutside = false;
    if (clickedOutside) requestPromptClose();
  });

  promptDialog.addEventListener("keydown", (event) => {
    if (discardConfirmation.hidden || event.key !== "Tab") return;
    const buttons = [keepEditing, discard];
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.shiftKey && current <= 0) {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (!event.shiftKey && current === buttons.length - 1) {
      event.preventDefault();
      buttons[0]?.focus();
    }
  });

  keepEditing.addEventListener("click", () => {
    hideDiscardConfirmation();
    promptText.focus();
  });
  discard.addEventListener("click", () => finishPrompt(true));

  async function load(): Promise<void> {
    if (loadPending) return;
    loadPending = true;
    loadRetry.disabled = true;
    historyLoadRetry.disabled = true;
    loadProblem.hidden = true;
    historyLoadProblem.hidden = true;
    try {
      await serial(async () => {
        try {
          state = await aiApi.dictationEditing();
          loadProblem.hidden = true;
          historyLoadProblem.hidden = true;
          if (pendingWrites === 0) renderState();
          notify(state);
        } catch {
          loadMessage.textContent = LOAD_ERROR;
          historyLoadMessage.textContent = LOAD_ERROR;
          loadProblem.hidden = false;
          historyLoadProblem.hidden = false;
        }
      });
    } finally {
      loadPending = false;
      loadRetry.disabled = false;
      historyLoadRetry.disabled = false;
    }
  }

  async function saveModel(model: AiChoice | null): Promise<boolean> {
    if (state && sameChoice(state.model, model)) return true;
    return savePartial({ model }, null);
  }

  loadRetry.addEventListener("click", () => void load());
  historyLoadRetry.addEventListener("click", () => void load());

  return { load, saveModel };
}
