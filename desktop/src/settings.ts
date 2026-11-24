import { byId, errorMessage, invoke, listen } from "./bridge";
import { accessibilityStatus as permissionStatusFor } from "./accessibility-status";
import { renderDisabledPrograms } from "./disabled-programs";
import {
  learningJournalExportFailureMessage,
  learningJournalExportMessage,
  learningJournalImportFailureMessage,
  learningJournalImportMessage,
} from "./learning-journal";
import { remaining, type Overview } from "./types";

const checkKey = byId<HTMLButtonElement>("check-key");
const dictationKey = byId<HTMLButtonElement>("dictation-key");
const dictationShortcut = byId<HTMLSelectElement>("dictation-shortcut");
const dictationMaxDuration = byId<HTMLSelectElement>("dictation-max-duration");
const dictationLimit = byId<HTMLParagraphElement>("dictation-limit");
const dictationError = byId<HTMLParagraphElement>("dictation-error");
const dictationByokNote = byId<HTMLParagraphElement>("dictation-byok-note");
const resetShortcuts = byId<HTMLButtonElement>("reset-shortcuts");
const shortcutError = byId<HTMLParagraphElement>("shortcut-error");
const checkAsYouType = byId<HTMLInputElement>("check-as-you-type");
const disabledPrograms = byId<HTMLDivElement>("disabled-programs");
const disabledProgramsError = byId<HTMLParagraphElement>("disabled-programs-error");
const accessibility = byId<HTMLButtonElement>("accessibility");
const accessibilityStatus = byId<HTMLSpanElement>("accessibility-status");
const microphone = byId<HTMLButtonElement>("microphone");
const keyLive = byId<HTMLParagraphElement>("key-live");
const status = byId<HTMLParagraphElement>("status");
const server = byId<HTMLInputElement>("server");
const openEditor = byId<HTMLButtonElement>("open-editor");
const version = byId<HTMLSpanElement>("version");
const learningJournal = byId<HTMLElement>("learning-journal");
const exportLearningJournal = byId<HTMLButtonElement>("export-learning-journal");
const importLearningJournal = byId<HTMLButtonElement>("import-learning-journal");
const learningJournalStatus = byId<HTMLParagraphElement>("learning-journal-status");
const learningImportDialog = byId<HTMLDialogElement>("learning-import-confirmation");
const learningImportConfirm = byId<HTMLButtonElement>("learning-import-confirm");
const learningImportCancel = byId<HTMLButtonElement>("learning-import-cancel");

let os = "";
let latestOverview: Overview | null = null;
// The button that is recording a new key.
let recording: HTMLButtonElement | null = null;
let savingDisabledPrograms = false;
let learningJournalBusy = false;
let pendingLearningJournal: string | null = null;

// Shortcut accelerators as people read them: ⌃⌥G on macOS, Ctrl+Alt+G elsewhere.
function keys(accelerator: string): string {
  const rightKey = accelerator.trim().toLowerCase();
  if (rightKey === "rightcommand") return "Right Command";
  if (rightKey === "rightoption") return "Right Option";
  if (rightKey === "rightcontrol") return "Right Control";
  return accelerator
    .split("+")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => {
      switch (token.toUpperCase()) {
        case "CONTROL":
        case "CTRL":
          return os === "macos" ? "⌃" : "Ctrl";
        case "OPTION":
        case "ALT":
          return os === "macos" ? "⌥" : "Alt";
        case "SHIFT":
          return os === "macos" ? "⇧" : "Shift";
        case "COMMAND":
        case "CMD":
        case "SUPER":
          return os === "macos" ? "⌘" : "Super";
        default:
          return token.length === 1 ? token.toUpperCase() : token;
      }
    })
    .join(os === "macos" ? "" : "+");
}

function line(text: string, className: string): HTMLParagraphElement {
  const p = document.createElement("p");
  p.textContent = text;
  p.className = className;
  return p;
}

// One calm line about the workspace: what is left today, or what went wrong.
function renderStatus(overview: Overview) {
  const { account } = overview;
  const lines: HTMLElement[] = [];
  if (account.notice) lines.push(line(account.notice, "notice"));
  if (account.signedIn) {
    const checks = remaining(account.checks);
    const seconds = remaining(account.dictationSeconds);
    const parts: string[] = [];
    if (checks !== null) parts.push(`${checks} ${checks === 1 ? "check" : "checks"} left today`);
    if (seconds !== null) parts.push(`${Math.floor(seconds / 60)} min of dictation left`);
    if (parts.length) lines.push(line(parts.join(" · "), "hint"));
    if (!account.remembered) {
      lines.push(line("The workspace could not be saved, so it lasts until gloss restarts.", "hint"));
    }
  }
  if (overview.shortcutError) lines.push(line(overview.shortcutError, "error"));
  status.replaceChildren(...lines);
}

function render(overview: Overview) {
  latestOverview = overview;
  os = overview.os;
  checkKey.dataset.value = overview.settings.checkShortcut;
  const isPhysicalKey = ["RightCommand", "RightOption", "RightControl"].includes(overview.settings.dictationShortcut);
  const mac = overview.os === "macos";
  learningJournal.toggleAttribute("hidden", !mac);
  for (const option of dictationShortcut.options) {
    if (option.value !== "custom") {
      option.disabled = !mac;
      option.hidden = !mac;
    }
  }
  dictationShortcut.value = isPhysicalKey && mac ? overview.settings.dictationShortcut : "custom";
  dictationKey.dataset.value = isPhysicalKey ? "" : overview.settings.dictationShortcut;
  dictationKey.hidden = dictationShortcut.value !== "custom";
  if (!recording) {
    checkKey.textContent = keys(overview.settings.checkShortcut);
    dictationKey.textContent = dictationKey.dataset.value
      ? keys(dictationKey.dataset.value)
      : "Record a combination";
  }
  dictationMaxDuration.value = String(overview.settings.dictationMaxDurationMinutes);
  dictationLimit.textContent = `Up to ${overview.settings.dictationMaxDurationMinutes} minutes per recording. The server may set a shorter limit.`;
  dictationByokNote.hidden = overview.account.accessMode !== "byok";
  renderStatus(overview);
  server.value = overview.settings.serverUrl;
  // The permission rows are macOS-specific; elsewhere the system asks itself.
  accessibility.closest(".permission-row")?.toggleAttribute("hidden", !mac);
  microphone.closest(".permission-row")?.toggleAttribute("hidden", !mac);
  // Live, visible Accessibility status driven by the latest overview.
  const permissionStatus = permissionStatusFor(overview.accessibility);
  accessibilityStatus.dataset.state = permissionStatus.state;
  accessibilityStatus.textContent = permissionStatus.label;
  keyLive.hidden = !overview.account.shortcutPressed;
  // Checking as you type needs the same Accessibility permission anyway.
  checkAsYouType.checked = overview.settings.checkAsYouType;
  renderDisabledPrograms({
    container: disabledPrograms,
    disabledPrograms: overview.settings.disabledPrograms,
    currentProgram: overview.currentProgram,
    onChange: (programs) => {
      if (savingDisabledPrograms) return;
      savingDisabledPrograms = true;
      disabledProgramsError.textContent = "";
      disabledPrograms.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button").forEach((control) => {
        control.disabled = true;
      });
      void invoke<Overview>("save_disabled_programs", { programs })
        .then(render)
        .catch((failure) => {
          if (latestOverview) render(latestOverview);
          disabledProgramsError.textContent = errorMessage(failure);
        })
        .finally(() => {
          savingDisabledPrograms = false;
        });
    },
  });
  checkAsYouType.closest("section")?.toggleAttribute("hidden", !mac);
  version.textContent = `Version ${overview.version}`;
}

type AutomaticLocalCheck = { token: number; text: string };
type LocalCheckWorkerRequest = AutomaticLocalCheck & { id: number };
type LocalCheckWorkerResponse = LocalCheckWorkerRequest & { suggestions: import("./types").Suggestion[] };
type LocalCheckWorker = Worker & {
  onmessage: ((event: MessageEvent<LocalCheckWorkerResponse>) => void) | null;
};

let localCheckWorker: LocalCheckWorker | null = null;
let localCheckRequestId = 0;
const pendingLocalChecks = new Map<number, AutomaticLocalCheck>();

function completeLocalCheck(request: AutomaticLocalCheck, suggestions: import("./types").Suggestion[]) {
  void invoke("complete_auto_check", { ...request, suggestions }).catch(() => {});
}

function getLocalCheckWorker(): LocalCheckWorker {
  if (!localCheckWorker) {
    localCheckWorker = new Worker(new URL("./local-checker.worker.ts", import.meta.url), { type: "module" }) as LocalCheckWorker;
    localCheckWorker.onmessage = (event) => {
      const request = pendingLocalChecks.get(event.data.id);
      pendingLocalChecks.delete(event.data.id);
      if (request) completeLocalCheck(request, event.data.suggestions);
    };
    localCheckWorker.onerror = () => {
      localCheckWorker?.terminate();
      localCheckWorker = null;
      for (const request of pendingLocalChecks.values()) completeLocalCheck(request, []);
      pendingLocalChecks.clear();
    };
  }
  return localCheckWorker;
}

void listen<AutomaticLocalCheck>("automatic-local-check", (request) => {
  try {
    const id = ++localCheckRequestId;
    pendingLocalChecks.set(id, request);
    getLocalCheckWorker().postMessage({ ...request, id });
  } catch {
    const id = localCheckRequestId;
    pendingLocalChecks.delete(id);
    completeLocalCheck(request, []);
  }
}).catch(() => {});

function selectedDictationShortcut(): string | null {
  if (dictationShortcut.value === "custom") {
    const custom = dictationKey.dataset.value?.trim();
    return custom || null;
  }
  return dictationShortcut.value;
}

function selectedDictationDuration(): number {
  const minutes = Number(dictationMaxDuration.value);
  return [5, 15, 30].includes(minutes) ? minutes : 15;
}

function saveDictationSettings(dictation: string, maxDurationMinutes: number) {
  if (shortcutBusy) return;
  clearRecording();
  shortcutBusy = true;
  dictationError.textContent = "";
  dictationShortcut.disabled = true;
  dictationKey.disabled = true;
  dictationMaxDuration.disabled = true;
  const previous = latestOverview;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("save_dictation_settings", { dictation, maxDurationMinutes }));
    } catch (failure) {
      if (previous) render(previous);
      dictationError.textContent = errorMessage(failure);
    } finally {
      shortcutBusy = false;
      dictationShortcut.disabled = false;
      dictationKey.disabled = false;
      dictationMaxDuration.disabled = false;
    }
  });
}

async function run(button: HTMLButtonElement | null, error: HTMLElement | null, action: () => Promise<Overview>) {
  if (button) button.disabled = true;
  if (error) error.textContent = "";
  try {
    render(await action());
    return true;
  } catch (failure) {
    if (error) error.textContent = errorMessage(failure);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

accessibility.addEventListener("click", () => {
  void run(accessibility, null, () => invoke<Overview>("open_accessibility_settings"));
});
microphone.addEventListener("click", () => void invoke("open_microphone_settings"));
openEditor.addEventListener("click", () => void invoke("open_editor"));
exportLearningJournal.addEventListener("click", () => {
  if (learningJournalBusy) return;
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<string | null>("export_learning_journal")
    .then((savedPath) => {
      if (savedPath) learningJournalStatus.textContent = learningJournalExportMessage(savedPath);
    })
    .catch((failure) => {
      learningJournalStatus.textContent = learningJournalExportFailureMessage(failure);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
importLearningJournal.addEventListener("click", () => {
  if (learningJournalBusy) return;
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<string | null>("choose_learning_journal")
    .then((contents) => {
      if (contents === null) return;
      pendingLearningJournal = contents;
      learningImportDialog.showModal();
    })
    .catch(() => {
      learningJournalStatus.textContent = learningJournalImportFailureMessage(null);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
learningImportCancel.addEventListener("click", () => {
  pendingLearningJournal = null;
  learningImportDialog.close();
});
learningImportDialog.addEventListener("cancel", () => {
  pendingLearningJournal = null;
});
learningImportConfirm.addEventListener("click", () => {
  if (learningJournalBusy || pendingLearningJournal === null) {
    learningImportDialog.close();
    return;
  }
  const contents = pendingLearningJournal;
  pendingLearningJournal = null;
  learningImportDialog.close();
  learningJournalBusy = true;
  learningJournalStatus.textContent = "";
  exportLearningJournal.disabled = true;
  importLearningJournal.disabled = true;
  void invoke<{ imported: number; alreadyPresent: number }>("import_learning_journal", { contents })
    .then((result) => {
      learningJournalStatus.textContent = learningJournalImportMessage(result);
    })
    .catch((failure) => {
      learningJournalStatus.textContent = learningJournalImportFailureMessage(failure);
    })
    .finally(() => {
      learningJournalBusy = false;
      exportLearningJournal.disabled = false;
      importLearningJournal.disabled = false;
    });
});
checkAsYouType.addEventListener("change", () => {
  void run(null, null, () =>
    invoke<Overview>("set_check_as_you_type", { enabled: checkAsYouType.checked }),
  );
});

// A shortcut is recorded by clicking it and pressing the keys together. While
// a field records, global shortcuts are paused; the native modifier monitor
// ignores this app's focused windows, so recording never starts dictation.
const KEY_NAMES: Record<string, string> = {
  Space: "Space",
  Comma: "Comma",
  Period: "Period",
  Slash: "Slash",
  Semicolon: "Semicolon",
  Quote: "Quote",
  BracketLeft: "BracketLeft",
  BracketRight: "BracketRight",
  Backslash: "Backslash",
  Minus: "Minus",
  Equal: "Equal",
  Backquote: "Backquote",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "ArrowUp",
  ArrowDown: "ArrowDown",
  ArrowLeft: "ArrowLeft",
  ArrowRight: "ArrowRight",
};

function keyName(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  return KEY_NAMES[code] ?? null;
}

function accelerator(event: KeyboardEvent): string | null {
  // Plain typing keys cannot become a global shortcut.
  const key = keyName(event.code);
  if (!key) return null;
  const modifiers: string[] = [];
  if (event.ctrlKey) modifiers.push("Control");
  if (event.altKey) modifiers.push("Alt");
  if (event.shiftKey) modifiers.push("Shift");
  if (event.metaKey) modifiers.push(os === "macos" ? "Command" : "Super");
  return modifiers.length ? [...modifiers, key].join("+") : null;
}

// Serialize the native pause/save/resume calls. A blur or Escape must never
// resume an old registration after a successful save of a new shortcut.
let shortcutOperation = Promise.resolve();
let shortcutBusy = false;
let rightOptionCandidate = false;

function queueShortcut(action: () => Promise<void>) {
  shortcutOperation = shortcutOperation.then(action).catch((failure) => {
    shortcutError.textContent = errorMessage(failure);
  });
}

function clearRecording() {
  if (recording) {
    recording.classList.remove("recording");
    recording.textContent = recording === dictationKey && !recording.dataset.value
      ? "Record a combination"
      : keys(recording.dataset.value ?? "");
  }
  recording = null;
  rightOptionCandidate = false;
}

function startRecording(button: HTMLButtonElement) {
  if (shortcutBusy) return;
  clearRecording();
  recording = button;
  button.classList.add("recording");
  button.textContent = "Press keys · Esc cancels";
  shortcutError.textContent = "";
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      await invoke("suspend_shortcuts");
    } catch (failure) {
      clearRecording();
      render(await invoke<Overview>("resume_shortcuts"));
      throw failure;
    } finally {
      shortcutBusy = false;
    }
  });
}

function cancelRecording() {
  if (!recording) return;
  clearRecording();
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("resume_shortcuts"));
    } finally {
      shortcutBusy = false;
    }
  });
}

function saveShortcut(check: string, dictation: string) {
  clearRecording();
  shortcutBusy = true;
  queueShortcut(async () => {
    try {
      render(await invoke<Overview>("save_shortcuts", { check, dictation }));
    } catch (failure) {
      // The backend keeps the previous settings and restores registration.
      render(await invoke<Overview>("resume_shortcuts"));
      throw failure;
    } finally {
      shortcutBusy = false;
    }
  });
}

function acceptShortcut(button: HTMLButtonElement, value: string) {
  if (button === dictationKey) {
    saveDictationSettings(value, selectedDictationDuration());
    return;
  }
  const dictation = latestOverview?.settings.dictationShortcut ?? dictationKey.dataset.value ?? "";
  saveShortcut(button === checkKey ? value : (checkKey.dataset.value ?? ""), dictation);
}

for (const button of [checkKey, dictationKey]) {
  button.addEventListener("click", () => startRecording(button));
}

dictationShortcut.addEventListener("change", () => {
  dictationError.textContent = "";
  dictationKey.hidden = dictationShortcut.value !== "custom";
  if (dictationShortcut.value === "custom") {
    if (!dictationKey.dataset.value) dictationKey.textContent = "Record a combination";
    return;
  }
  saveDictationSettings(dictationShortcut.value, selectedDictationDuration());
});

dictationMaxDuration.addEventListener("change", () => {
  const shortcut = selectedDictationShortcut();
  if (!shortcut) {
    dictationError.textContent = "Record a custom shortcut before saving the recording limit.";
    if (latestOverview) dictationMaxDuration.value = String(latestOverview.settings.dictationMaxDurationMinutes);
    return;
  }
  saveDictationSettings(shortcut, selectedDictationDuration());
});

// Only explicit recording can change saved keys; Enter/Space that activates
// the button must not itself select a shortcut.
window.addEventListener("keydown", (event) => {
  if (!recording) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancelRecording();
    return;
  }
  if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) {
    cancelRecording();
    return;
  }
  event.preventDefault();
  if (shortcutBusy || event.repeat) return;
  if (recording === dictationKey && os === "macos" && event.code === "AltRight"
      && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
    // Wait for release, so right Option can also be part of a combination.
    rightOptionCandidate = true;
    recording.textContent = "right Option";
    return;
  }
  rightOptionCandidate = false;
  const value = accelerator(event);
  if (value) {
    acceptShortcut(recording, value);
  } else if (!["Control", "Alt", "Shift", "Meta"].includes(event.key)) {
    shortcutError.textContent = "Hold Control, Alt or Command while you press the key.";
  }
}, true);

window.addEventListener("keyup", (event) => {
  if (recording && !shortcutBusy && rightOptionCandidate && event.code === "AltRight") {
    event.preventDefault();
    acceptShortcut(recording, "RightOption");
  }
}, true);

window.addEventListener("blur", cancelRecording);
resetShortcuts.addEventListener("click", () => {
  if (shortcutBusy) return;
  shortcutError.textContent = "";
  saveShortcut("Control+Alt+G", os === "macos" ? "RightCommand" : "Control+Alt+D");
});

// Coming back from System Settings should show a newly granted permission.
window.addEventListener("focus", () => {
  void invoke<Overview>("get_overview").then(render, () => undefined);
});

void listen<Overview>("overview", render);
void invoke<Overview>("get_overview").then(render);
void invoke<Overview>("refresh_account").then(render, () => undefined);
